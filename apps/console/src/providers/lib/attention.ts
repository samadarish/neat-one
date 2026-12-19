import { useMemo } from 'react';
import { PRICE_MOVE_PCT, PRICE_WINDOW_MS, type OverviewChange, type AttentionKind, type OverviewCompare, type OverviewPriceDetail, type OverviewErrors, type HealthReason, type OverviewHealth, type OverviewMargins, type OwnBackground, type OverviewOwn, type PriceChange, type PriceMove, type OverviewVerdict, type Runway, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { pct, reasonText } from '../components/HealthTable';
import { runwayText } from '../components/Runway';
import { asSentence, stalledText, useOverviewChangeLog, useChanges, useOverviewCompare, useOverviewErrors, useOverviewHealth, useOverviewMargins, useOverviewOwn, useRunway, useUpstreamDetails, useUpstreams, useUpstreamsMeta, useOverviewVerdicts } from './upstreams';
import { browserSession, connectLabel, connectProblem, needsConnect } from './connect';
import { amount, balance, dateTime, percent, relative, usd } from './format';
import { keyName, moveDetail, movePct, shower, type Show } from './paid';

/**
 * Everything that needs you, gathered from every part of the dashboard, each
 * with the page that fixes it. The Overview lists them; the tab bar counts the
 * ones to fix now from the server's summary, which works them out by the same
 * rules (bff upstreams/summary.ts `urgentItems`; a test compares the two).
 */
export type { AttentionKind };
export type Attention = { key: string; tone: 'danger' | 'warning' | 'info'; kind: AttentionKind; title: string; detail: string; to: string; action: string };

export const attentionKinds: Array<{ id: AttentionKind; label: string; about: string }> = [
  { id: 'change', label: 'Changes', about: 'Changes that stopped part-way, whose result is not known, or that left a temporary key' },
  { id: 'errors', label: 'Errors', about: 'Failures you must act on: balance, capacity, rejected keys' },
  { id: 'balance', label: 'Balance', about: 'Balances that run out within two weeks at the pace you spend them' },
  { id: 'health', label: 'Health', about: 'Models that are down, slow, rate-limited or not caching' },
  { id: 'prices', label: 'Prices', about: 'Rises, 4-hour price moves, and charges that differ from the price list' },
  { id: 'margins', label: 'Margins', about: 'Models sold below cost or with no known cost' },
  { id: 'setup', label: 'Setup', about: 'Sign-ins, accounts and model names to finish setting up' },
];

/**
 * Changes this dashboard made that need you (13.5): one that stopped
 * part-way, one whose result is not known, an undo that stopped part-way, and
 * a temporary key a test or an undo could not delete. A change that changed
 * nothing (failed) is not listed. Each links to its entry in the change log.
 */
export function changeLogItems(log: OverviewChange[] | undefined, upstreams: Upstream[] = []): Attention[] {
  const items: Attention[] = [];
  const names = new Map(upstreams.map(upstream => [upstream.id, upstream.name]));
  const nameOf = (id: string) => names.get(id) ?? id;
  for (const change of log ?? []) {
    const to = `/admin/providers/log?change=${encodeURIComponent(change.id)}`;
    const why = change.message?.trim() ? `${change.message.trim().replace(/[.!?]+$/, '')}. ` : '';
    if (change.state === 'stopped') items.push({ key: `change-${change.id}`, kind: 'change', tone: 'danger', title: `A change stopped part-way: ${change.title}`, detail: `${why}Part of it was made. Retry sends the rest as you approved it; Clean up undoes what was made.`, to, action: 'Retry or clean up' });
    else if (change.state === 'unknown') items.push({ key: `change-${change.id}`, kind: 'change', tone: 'danger', title: `A change’s result is not known: ${change.title}`, detail: `${why}A reply was lost, so one step may or may not have been made. Check again reads it back before anything else is offered.`, to, action: 'Check' });
    else if (change.state === 'undo_stopped') items.push({ key: `change-${change.id}`, kind: 'change', tone: 'danger', title: `An undo stopped part-way: ${change.title}`, detail: `${why}Part of it was put back. Retry the undo, or check again if a step’s result is not known.`, to, action: 'Open' });
    for (const left of change.leftover ?? []) items.push({
      key: `leftover-${change.id}-${left.upstreamId}-${left.name}`, kind: 'change', tone: 'warning',
      title: `Temporary key left on ${nameOf(left.upstreamId)}`,
      detail: `${left.name}, from “${change.title}”, could not be deleted. Clean up deletes it and nothing else.`, to, action: 'Clean up',
    });
  }
  return items;
}

/**
 * Stage 4: background work that has stopped, or background reading of your
 * Sub2API that fails. One item at most, whatever the number of failed runs; it
 * links to the "Your Sub2API" fact on My groups, which says since when and why.
 * Nothing while background work is off (the server sends no status) or fine.
 */
export function backgroundItems(background: OwnBackground | undefined, now = Date.now()): Attention[] {
  if (!background) return [];
  const item = { key: 'background', kind: 'setup' as const, tone: 'danger' as const, to: '/admin/providers/margins', action: 'See why' };
  if (background.stalled) return [{ ...item, title: stalledText(background, now), detail: 'No server has run it for over 5 minutes, so providers are not synced on schedule and your Sub2API is not read in the background. Pages still read your Sub2API with your own session.' }];
  if (background.own === 'failing') return [{ ...item, title: 'Background reading of your Sub2API is failing', detail: background.message?.trim() ? asSentence(background.message) : 'Pages still read it with your own session.' }];
  return [];
}

/** Error issues you must act on: balance, capacity, keys. One item each. */
function errorItems(errors: OverviewErrors | undefined): Attention[] {
  if (!errors) return [];
  return errors.issues.filter(issue => issue.urgent).map(issue => ({
    key: `error-${issue.id}`, kind: 'errors' as const, tone: issue.ongoing ? 'danger' as const : 'warning' as const,
    title: `${issue.upstreamName}: ${issue.title.toLowerCase()}${issue.ongoing ? ', happening now' : ''}`,
    detail: `“${issue.message}” · ${issue.own.toLocaleString('en-US')} failed requests${issue.panel ? `, ${issue.panel.toLocaleString('en-US')} in its own log` : ''}, last ${relative(issue.lastAt)}. ${issue.action}`,
    to: `/admin/providers/${issue.upstreamId}?tab=errors`, action: 'See errors',
  }));
}

/** Balances to top up. One that already fails requests shows as its error instead, which says so and since when. */
function balanceItems(runways: Runway[] | undefined): Attention[] {
  return (runways ?? []).filter(item => !item.failingSince && (item.status === 'empty' || item.status === 'critical' || item.status === 'low')).map(item => ({
    key: `balance-${item.upstreamId}`, kind: 'balance' as const, tone: item.status === 'low' ? 'warning' as const : 'danger' as const,
    title: `${item.upstreamName}: ${item.status === 'empty' ? 'the balance is used up' : `${runwayText(item).toLowerCase().replace(' left', '')} of balance left`}`,
    detail: `About ${balance(item.estimateUsd)} is left and your accounts spend about ${balance(item.perDayUsd)} a day there.${item.unknownCostRequests ? ` ${item.unknownCostRequests.toLocaleString('en-US')} requests with no known cost are not counted, so it may be sooner.` : ''} Top up on its panel, then add the top-up on its page.`,
    to: `/admin/providers/${item.upstreamId}`, action: 'Open',
  }));
}

/** Providers that would add profit if more of your traffic went there: the three with most to gain. */
function verdictItems(verdicts: OverviewVerdict[] | undefined): Attention[] {
  return [...(verdicts ?? [])].filter(item => item.verdict === 'worth_it' && item.gainUsd >= 1).sort((left, right) => right.gainUsd - left.gainUsd).slice(0, 3).map(item => {
    const top = item.lines.find(line => line.kind === 'cheaper');
    return {
      key: `worth-${item.upstreamId}`, kind: 'margins' as const, tone: 'info' as const,
      title: `${item.upstreamName} would add about ${balance(item.gainUsd)} a week`,
      detail: `It is cheaper than what serves ${item.cheaperFor} of your models now${top ? `, most of all ${top.model} in ${top.groupName}` : ''}. It can be set up from its page without opening either panel.`,
      to: `/admin/providers/${item.upstreamId}`, action: 'See where',
    };
  });
}

/** Health problems worth acting on, one item per provider group and kind of problem. */
function healthItems(health: OverviewHealth | undefined, skipDown: Set<string>): Attention[] {
  if (!health) return [];
  const items: Attention[] = [];
  const grouped = new Map<string, { rows: OverviewHealth['rows']; reason: HealthReason }>();
  for (const row of health.rows) for (const reason of row.reasons) {
    const kind = reason.kind === 'low_success' ? 'failing' : reason.kind;
    const key = `${row.upstreamId}/${row.group}/${kind}`;
    const entry = grouped.get(key) ?? { rows: [], reason };
    entry.rows.push(row);
    grouped.set(key, entry);
  }
  for (const [key, { rows, reason }] of grouped) {
    const row = rows[0]!;
    const where = `${row.upstreamName} · ${row.group ?? 'group not chosen'}`;
    const models = rows.map(item => item.model).join(', ');
    const base = { key, kind: 'health' as const, to: `/admin/providers/${row.upstreamId}?tab=health`, action: 'See health' };
    if (reason.kind === 'failing' || reason.kind === 'low_success') {
      // A provider that is down because of an issue you must fix shows once, as that issue (it says why and what to do).
      if (!skipDown.has(row.upstreamId)) items.push({ ...base, tone: 'danger', title: `${where} is down`, detail: `${models}. ${reasonText(reason)}` });
    } else if (reason.kind === 'cache') {
      const loss = rows.flatMap(item => item.reasons).filter((item): item is Extract<HealthReason, { kind: 'cache' }> => item.kind === 'cache').reduce((sum, item) => sum + (item.lossUsd ?? 0), 0);
      items.push({ ...base, tone: 'warning', title: `${where}: caching looks broken`, detail: `${models}: cache hit ${pct(reason.hitPct)} against ${pct(reason.peerPct)} at other providers.${loss ? ` About ${usd(loss)} more in the last 24 hours.` : ''}` });
    }
    else if (reason.kind === 'rate_limited') items.push({ ...base, tone: 'warning', title: `${where} rate-limits ${pct(reason.pct)} of requests`, detail: `${models}. ${reasonText(reason)}` });
    else if (reason.kind === 'slow_ttft') items.push({ ...base, tone: 'info', title: `${where} is slow to start answering`, detail: `${models}. ${reasonText(reason)}` });
    else items.push({ ...base, tone: 'warning', title: `${where}: requests failing`, detail: `${models}. ${reasonText(reason)}` });
  }
  return items;
}

/**
 * Browser sign-ins to make or make again: nothing is read from those panels
 * until then. The link opens Connect on the provider's page. None in demo
 * mode, where Connect is switched off and nothing could fix them.
 */
export function connectItems(upstreams: Upstream[], live = true): Attention[] {
  if (!live) return [];
  return upstreams.flatMap(upstream => {
    const session = browserSession(upstream);
    if (!session || session.state !== 'needs_connect') return [];
    const problem = connectProblem(session);
    return [{
      key: `connect-${upstream.id}`, kind: 'setup' as const, tone: 'danger' as const,
      title: `${upstream.name}: ${problem.title.toLowerCase()}`,
      detail: `${problem.reason}${/[.!?]$/.test(problem.reason) ? '' : '.'} Nothing is read from this panel until you connect${session.connectedAt ? ' again' : ''}.`,
      to: `/admin/providers/${encodeURIComponent(upstream.id)}?connect=1`, action: connectLabel(session),
    }];
  });
}

/** One provider group's model, to match a charged price with a price change. */
const pairKey = (upstreamId: string, group: string, model: string) => `${upstreamId}\u0000${group}\u0000${model}`;

/**
 * Every provider price the panel's own logs disagree with, in your catalog or
 * not: either way its costs use what the logs charge. A marketplace's
 * (`marketplaces`) are left out: its price list is a placeholder, so what its
 * requests pay always differs from it, and moves of what they pay are
 * `moveItems` instead.
 */
function chargedSources(report: OverviewCompare, marketplaces: ReadonlySet<string> = new Set()) {
  // Every one, whichever provider groups Compare prices shows for each model (CompareView.charged).
  return report.charged.filter(source => !marketplaces.has(source.upstreamId));
}

/**
 * Listed prices the panel's own logs disagree with. Costs already use what the
 * logs charge; charging more than the list (or for what it shows as free) is to
 * fix now, charging less is to check.
 */
export function chargedItems(report: OverviewCompare, marketplaces: ReadonlySet<string> = new Set()): Attention[] {
  return chargedSources(report, marketplaces).map(source => {
    const diff = source.logCheckPct;
    const where = `${source.upstreamName} · ${source.group}: ${source.model}`;
    const base = { key: `check-${source.upstreamId}-${source.group}-${source.model}`, kind: 'prices' as const, to: `/admin/providers/${source.upstreamId}?tab=logs`, action: 'See logs' };
    if (diff === null) return {
      ...base, tone: 'danger' as const, title: `${where} is charged for, but its price list shows it as free`,
      detail: 'The panel’s own logs charge for it. Costs and margins now use what it really charges, or show no known cost until its logs show the price. Check before routing more traffic here.',
    };
    const over = diff > 0;
    return {
      ...base, tone: over ? 'danger' as const : 'warning' as const,
      title: `${where} is charged ${Math.abs(diff).toFixed(1)}% ${over ? 'more' : 'less'} than its listed price`,
      detail: over
        ? 'The panel’s own logs charge more than its price list says. Costs and margins now use what it really charges. Check before routing more traffic here.'
        : 'The panel’s own logs charge less than its price list says. Costs and margins now use what it really charges, so they change if it starts charging its listed price.',
    };
  });
}

/**
 * Price changes worth an item: rises in the last 7 days that reach your
 * groups, and silent changes (the logs charge something the price list does
 * not show). A silent change to a model's price that the logs still charge is
 * its charged item instead, which also says what costs now use; a silent cut
 * is to check, not to fix. A marketplace's moves of the 4-hour average
 * (`average`) are `moveItems`.
 */
export function changeItems(changes: PriceChange[], report: OverviewCompare, now = Date.now()): Attention[] {
  return alertedChanges(changes, report, now).map(change => {
    const what = change.model ? change.model : `the ${change.group} group multiplier`;
    const cut = change.changePct < 0;
    return {
      key: `change-${change.id}`, kind: 'prices' as const, tone: change.silent && cut ? 'warning' as const : 'danger' as const,
      title: change.silent ? `${change.upstreamName} charges ${Math.abs(change.changePct).toFixed(1)}% ${cut ? 'less' : 'more'} for ${what} than its price list says` : `${change.upstreamName} raised ${what} by ${percent(change.changePct)} ${relative(change.at)}`,
      detail: `${change.change.kind === 'multiplier' ? `×${change.change.from} → ×${change.change.to}` : 'New base price'} in ${change.group}.${change.affects.length ? ` Affects your ${change.affects.map(affected => `${affected.groupName} (${affected.share}% of its traffic)`).join(', ')}.` : ' None of your groups use it yet.'}`,
      to: '/admin/providers/changes', action: 'See changes',
    };
  });
}

/** The changes `changeItems` makes items of: rises in the last 7 days that reach your groups, and silent changes the charged items do not already say. */
function alertedChanges(changes: PriceChange[], report: OverviewCompare, now: number): PriceChange[] {
  const weekAgo = now - 7 * 86_400_000;
  const charged = new Set(chargedSources(report).map(source => pairKey(source.upstreamId, source.group, source.model)));
  return changes.filter(item => !item.average).filter(item => item.silent ? !(item.model && charged.has(pairKey(item.upstreamId, item.group, item.model))) : item.changePct > 0 && item.affects.length && Date.parse(item.at) >= weekAgo);
}

/**
 * The provider groups' models that already have a price item, with when: a
 * charged price (`chargedItems`, null: now) or a change (`changeItems`, its
 * time; a group multiplier's covers every model of the group, as
 * `pairKey(…, ANY_MODEL)`). A 4-hour move of the same price around the same
 * time says the same thing again, so `moveItems` leaves it out (`coveredBy`).
 */
export function pricedPairs(changes: PriceChange[], report: OverviewCompare, marketplaces: ReadonlySet<string> = new Set(), now = Date.now()): Map<string, Array<string | null>> {
  const pairs = new Map<string, Array<string | null>>();
  const add = (pair: string, at: string | null) => pairs.set(pair, [...pairs.get(pair) ?? [], at]);
  for (const source of chargedSources(report, marketplaces)) add(pairKey(source.upstreamId, source.group, source.model), null);
  for (const change of alertedChanges(changes, report, now)) add(pairKey(change.upstreamId, change.group, change.model ?? ANY_MODEL), change.at);
  return pairs;
}
const ANY_MODEL = '\u0000*';

/** Whether a move whose newer 4 hours began at `at` is an item already (`pricedPairs`): a charged price, or a change within 8 hours of it. */
function coveredBy(covered: ReadonlyMap<string, Array<string | null>>, upstreamId: string, group: string, model: string, at: string): boolean {
  return [...covered.get(pairKey(upstreamId, group, model)) ?? [], ...covered.get(pairKey(upstreamId, group, ANY_MODEL)) ?? []]
    .some(time => time === null || Math.abs(Date.parse(time) - Date.parse(at)) <= 2 * PRICE_WINDOW_MS);
}

/** What a move item needs of a price's move: as on GroupModelPrice, or as a marketplace change records it. */
type MoveFacts = Pick<PriceMove, 'from' | 'to' | 'changePct' | 'multiplier' | 'requests'>;
/** A move found, before it becomes an item: where it is, when the newer 4 hours began, and what moved. */
type Move = { upstreamId: string; upstreamName: string; what: string; key: string; at: string; move: MoveFacts; show: Show };

const DAY_MS = 86_400_000;
/** More moves than this at one provider fold into one item, so a busy marketplace does not fill the list. */
const MOVES_PER_PROVIDER = 3;

/** One move: a model's 4-hour average in one provider group, or one key's. A rise is to check; a cut is for information. */
function moveItem({ upstreamId, upstreamName, what, key, at, move, show }: Move): Attention {
  const { pct: change, of } = movePct(move);
  const up = change > 0;
  const where = `${upstreamName} · ${what}`;
  return {
    key, kind: 'prices', tone: up ? 'warning' : 'info',
    title: of === 'price' ? `${where} costs ${Math.abs(change).toFixed(1)}% ${up ? 'more' : 'less'} than the 4 hours before` : `${where}: the seller multiplier ${up ? 'rose' : 'fell'} ${Math.abs(change).toFixed(1)}%`,
    detail: `In the 4 hours from ${dateTime(at)}. ${moveDetail(move, show)} Costs and margins use the new average.`,
    to: `/admin/providers/${encodeURIComponent(upstreamId)}`, action: 'See prices',
  };
}

/** Several moves at one provider, as one item that names each with its signed %. */
function movesItem(moves: Move[]): Attention {
  const [first] = moves as [Move, ...Move[]];
  const changes = moves.map(item => movePct(item.move).pct);
  return {
    key: `moves-${first.upstreamId}`, kind: 'prices', tone: changes.some(change => change > 0) ? 'warning' : 'info',
    title: `${first.upstreamName}: ${moves.length} prices moved ${PRICE_MOVE_PCT}% or more against the 4 hours before`,
    detail: `${moves.map((item, index) => `${item.what} ${percent(changes[index]!)}`).join(', ')}. Costs and margins use the new averages.`,
    to: `/admin/providers/${encodeURIComponent(first.upstreamId)}`, action: 'See prices',
  };
}

/**
 * Moves of a model's 4-hour average price (or seller multiplier) by
 * PRICE_MOVE_PCT or more against the 4 hours before, in the same group and
 * with the same key, each once, and only those whose newer 4 hours began in
 * the last day (an idle model's last move does not stay for days):
 * - from the provider pages read here (`details`): a price's own move (its
 *   logs show one key), else each key's;
 * - else the newest recorded move of each model and key (`PriceChange.average`,
 *   measured the same way), for a provider whose page is not read here, and
 *   for a model and key a read page shows no move for now.
 * A price that already has an item (`covered`: `pricedPairs`, a charged
 * price or a rise on a provider that is not a marketplace) is left to it.
 * More than MOVES_PER_PROVIDER at one provider are one item that names them all.
 */
export function moveItems(changes: PriceChange[], details: OverviewPriceDetail[], now = Date.now(), covered: ReadonlyMap<string, Array<string | null>> = new Map()): Attention[] {
  const moves: Move[] = [];
  const fresh = (at: string) => now - Date.parse(at) <= DAY_MS;
  // Models whose page shows a move of the whole price, and the keys whose page shows their own.
  const priced = new Set<string>(), keyed = new Set<string>();
  for (const { upstream, prices } of details) {
    const show = shower(upstream.funding.unit, upstream.funding.unitsPerRawUnit);
    const at = { upstreamId: upstream.id, upstreamName: upstream.name, show };
    for (const price of prices) {
      const what = `${price.group}: ${price.model}`;
      const pair = pairKey(upstream.id, price.group, price.model);
      const key = `move-${upstream.id}-${price.group}-${price.model}`;
      const wanted = (move: PriceMove) => fresh(move.at) && !coveredBy(covered, upstream.id, price.group, price.model, move.at);
      if (price.move) {
        priced.add(pair);
        if (wanted(price.move)) moves.push({ ...at, what, key, at: price.move.at, move: price.move });
        continue;
      }
      for (const entry of price.byKey ?? []) {
        if (!entry.move) continue;
        keyed.add(`${pair}\u0000${entry.key}`);
        if (wanted(entry.move)) moves.push({ ...at, what: `${what} on ${keyName(entry)}`, key: `${key}-key-${entry.key}`, at: entry.move.at, move: entry.move });
      }
    }
  }
  const newest = new Map<string, PriceChange>();
  for (const change of changes) {
    if (!change.average || !change.model || !fresh(change.at) || coveredBy(covered, change.upstreamId, change.group, change.model, change.at)) continue;
    const pair = pairKey(change.upstreamId, change.group, change.model);
    const series = `${pair}\u0000${change.average.key?.key ?? ''}`;
    if (priced.has(pair) || keyed.has(series)) continue;
    const known = newest.get(series);
    if (!known || known.at < change.at) newest.set(series, change);
  }
  for (const change of newest.values()) {
    if (change.change.kind !== 'price' || !change.average) continue;
    const unit = change.change.unit;
    const onKey = change.average.key;
    moves.push({
      upstreamId: change.upstreamId, upstreamName: change.upstreamName, what: `${change.group}: ${change.model}${onKey ? ` on ${keyName(onKey)}` : ''}`,
      key: `move-${change.upstreamId}-${change.group}-${change.model}${onKey ? `-key-${onKey.key}` : ''}`, at: change.at,
      move: { from: change.change.from, to: change.change.to, changePct: change.changePct, requests: change.average.requests, ...(change.average.multiplier ? { multiplier: change.average.multiplier } : {}) },
      show: value => amount(value, unit),
    });
  }
  const byProvider = new Map<string, Move[]>();
  for (const move of moves) byProvider.set(move.upstreamId, [...byProvider.get(move.upstreamId) ?? [], move]);
  return [...byProvider.values()].flatMap(list => list.length > MOVES_PER_PROVIDER ? [movesItem(list)] : list.map(moveItem));
}

/** Providers whose logs carry seller multipliers: a change recorded as a 4-hour move, or a price with a seller multiplier on a page read here. */
export function marketplaceIds(changes: PriceChange[], details: OverviewPriceDetail[]): Set<string> {
  return new Set([...changes.filter(change => change.average).map(change => change.upstreamId), ...details.filter(detail => detail.prices.some(price => price.seller)).map(detail => detail.upstream.id)]);
}

/**
 * The providers whose page Needs attention reads, to see their 4-hour moves
 * and whether they are marketplaces: those with moves recorded, the
 * marketplaces Compare prices names, and those whose logs disagree with their
 * price list. A few, never every provider.
 */
export function priceSuspects(changes: PriceChange[], report: OverviewCompare): string[] {
  return [...new Set([...changes.filter(change => change.average).map(change => change.upstreamId), ...report.marketplaces, ...chargedSources(report).map(source => source.upstreamId)])].sort();
}

/** Keep the same provider order and alert selection as the individual provider reads. */
export function overviewDetails(changes: PriceChange[], report: OverviewCompare): OverviewPriceDetail[] {
  const moves = new Map(report.moves?.map(detail => [detail.upstream.id, detail]));
  return priceSuspects(changes, report).flatMap(id => moves.get(id) ?? []);
}

function otherItems(upstreams: Upstream[], margins: OverviewMargins, platform: OverviewOwn, report: OverviewCompare, changes: PriceChange[], details: OverviewPriceDetail[], live: boolean, now: number): Attention[] {
  // Rises that reach your groups and silent changes, moves of the 4-hour average (each price once), then anything charged differently from the price list.
  const marketplaces = marketplaceIds(changes, details);
  for (const id of report.marketplaces) marketplaces.add(id);
  const items: Attention[] = [...changeItems(changes, report, now), ...moveItems(changes, details, now, pricedPairs(changes, report, marketplaces, now)), ...chargedItems(report, marketplaces)];
  for (const group of margins.groups) {
    // Only margins whose cost is complete: a partial one leaves a provider out (My groups shows it as not known yet).
    const losing = group.rows.filter(row => row.coverage === 'full' && row.margin.blended !== null && row.margin.blended < 0);
    if (!losing.length) continue;
    const worst = losing.reduce((left, right) => right.margin.blended! < left.margin.blended! ? right : left);
    items.push({
      key: `losing-${group.group.id}`, kind: 'margins', tone: 'danger',
      title: `${group.group.name} sells ${losing.length === 1 ? worst.model : `${losing.length} models`} below cost`,
      detail: `${worst.model}: ${percent(worst.margin.blended)} margin.${worst.alternative ? ` ${worst.alternative.upstreamName} · ${worst.alternative.group} would make it ${percent(worst.alternative.marginPct)}.` : ' Raise the group multiplier or find a cheaper source.'}`,
      to: `/admin/providers/margins#group-${group.group.id}`, action: 'See group',
    });
  }
  for (const group of margins.groups) {
    const unpriced = group.rows.filter(row => row.coverage === 'none');
    if (unpriced.length) items.push({
      key: `uncosted-${group.group.id}`, kind: 'margins', tone: 'warning',
      title: `${group.group.name}: ${unpriced.length === 1 ? unpriced[0]!.model : `${unpriced.length} models`} ha${unpriced.length === 1 ? 's' : 've'} no known cost`,
      detail: `${unpriced.map(row => row.model).join(', ')}. The sources serving this group have no price for ${unpriced.length === 1 ? 'it' : 'them'}.${unpriced[0]!.alternative ? ` ${unpriced[0]!.alternative.upstreamName} · ${unpriced[0]!.alternative.group} prices it.` : ''}`,
      to: `/admin/providers/margins#group-${group.group.id}`, action: 'See group',
    });
  }
  items.push(...connectItems(upstreams, live));
  // A sync that failed because the browser sign-in needs connecting shows once, as that item.
  for (const upstream of upstreams.filter(item => item.lastSync.status === 'error' && !needsConnect(item))) {
    items.push({ key: `sync-${upstream.id}`, kind: 'setup', tone: 'danger', title: `${upstream.name}: last sync failed ${relative(upstream.lastSync.at)}`, detail: `${upstream.lastSync.message ?? ''}${upstream.lastSync.dataFrom ? ` Prices shown are from ${relative(upstream.lastSync.dataFrom)}.` : ''}`, to: `/admin/providers/${upstream.id}`, action: 'Fix sign-in' });
  }
  items.push(...backgroundItems(platform.background, now));
  const needGroup = platform.accounts.filter(account => account.match.upstreamId && !account.match.group);
  if (needGroup.length) items.push({ key: 'account-groups', kind: 'setup', tone: 'warning', title: `${needGroup.length} upstream account${needGroup.length === 1 ? ' needs its' : 's need their'} provider group`, detail: `${needGroup.map(account => account.name).join(', ')}. Until then their traffic has no known cost.`, to: '/admin/providers/accounts', action: 'Choose' });
  const unknownAccounts = platform.accounts.filter(account => !account.match.upstreamId && account.requests > 0);
  if (unknownAccounts.length) items.push({ key: 'account-unknown', kind: 'setup', tone: 'info', title: `${unknownAccounts.length} account${unknownAccounts.length === 1 ? '' : 's'} with traffic match no provider`, detail: unknownAccounts.map(account => `${account.name} (${account.match.reason.toLowerCase()})`).join('; '), to: '/admin/providers/accounts', action: 'Review' });
  for (const upstream of upstreams.filter(item => item.counts.missing > 0)) items.push({ key: `missing-${upstream.id}`, kind: 'setup', tone: 'info', title: `${upstream.name}: ${upstream.counts.missing} model price${upstream.counts.missing === 1 ? '' : 's'} not known yet`, detail: 'Wait for more usage logs or run a paid price test.', to: `/admin/providers/${upstream.id}`, action: 'Open' });
  if (report.unmatchedTotal) {
    // The names come those the most provider groups list first; the count is all of them.
    const names = report.unmatched.map(item => item.model);
    const count = report.unmatchedTotal;
    items.push({ key: 'unmatched', kind: 'setup', tone: 'info', title: `${count} provider model${count === 1 ? '' : 's'} not in your catalog`, detail: `${names.slice(0, 4).join(', ')}${count > 4 ? '…' : ''}. Map them to a catalog model to compare them.`, to: '/admin/providers/compare#unmatched', action: 'Map' });
  }
  return items;
}

const order = { danger: 0, warning: 1, info: 2 };

/** What the Needs attention list is built from: the reports it needs, and those whose items are left out while they cannot be read. */
export type AttentionInput = {
  upstreams: Upstream[]; margins: OverviewMargins; platform: OverviewOwn; report: OverviewCompare; changes: PriceChange[];
  /** The provider pages read for their 4-hour moves (priceSuspects). */
  details: OverviewPriceDetail[];
  health?: OverviewHealth; errors?: OverviewErrors; runway?: Runway[]; verdicts?: OverviewVerdict[]; changeLog?: OverviewChange[];
  /** Live mode: Connect items are listed. */
  live: boolean;
  now?: number;
};

/** Every item that needs you, most serious first; within one level: changes, errors, balance, health, prices, margins, setup. */
export function buildAttention(input: AttentionInput): Attention[] {
  const now = input.now ?? Date.now();
  const fixable = new Set((input.errors?.issues ?? []).filter(issue => issue.urgent && issue.ongoing).map(issue => issue.upstreamId));
  const items = [...changeLogItems(input.changeLog, input.upstreams), ...errorItems(input.errors), ...balanceItems(input.runway), ...healthItems(input.health, fixable), ...otherItems(input.upstreams, input.margins, input.platform, input.report, input.changes, input.details, input.live, now), ...verdictItems(input.verdicts)];
  return items.map((item, index) => ({ item, index })).sort((left, right) => order[left.item.tone] - order[right.item.tone] || left.index - right.index).map(entry => entry.item);
}

export function useAttention() {
  const upstreams = useUpstreams();
  const margins = useOverviewMargins();
  const own = useOverviewOwn();
  const report = useOverviewCompare();
  const changes = useChanges();
  const health = useOverviewHealth();
  const errors = useOverviewErrors();
  const runway = useRunway();
  const verdicts = useOverviewVerdicts();
  // Not in `needed`: a change log that cannot be read leaves its items out, never the whole list.
  const changeLog = useOverviewChangeLog();
  // Only a server known to show sample data drops the Connect items: until the mode is known they stay.
  const live = useUpstreamsMeta().data?.mode !== 'demo';
  const needed = [upstreams, margins, own, report, changes];
  // Only older servers need a second round of reads for price moves.
  const suspects = useMemo(() => report.data && !report.data.moves && changes.data ? priceSuspects(changes.data, report.data) : [], [report.data, changes.data]);
  const details = useUpstreamDetails(suspects);
  const loading = needed.some(query => query.isLoading) || details.some(query => query.isLoading);
  const failed = needed.find(query => query.isError);
  const ready = !loading && !failed;
  // Built again only when a read brought new data, not on every render.
  const detailStamp = details.map(query => query.dataUpdatedAt).join(',');
  const items = useMemo(() => ready ? buildAttention({
    upstreams: upstreams.data!, margins: margins.data!, platform: own.data!, report: report.data!, changes: changes.data!,
    details: report.data!.moves ? overviewDetails(changes.data!, report.data!) : details.flatMap(query => query.data ? [query.data] : []),
    ...(health.data ? { health: health.data } : {}), ...(errors.data ? { errors: errors.data } : {}), ...(runway.data ? { runway: runway.data } : {}),
    ...(verdicts.data ? { verdicts: verdicts.data } : {}), ...(changeLog.data ? { changeLog: changeLog.data } : {}), live,
  }) : [],
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `details` is a new array on every render; its data is followed by `detailStamp`.
  [ready, upstreams.data, margins.data, own.data, report.data, changes.data, health.data, errors.data, runway.data, verdicts.data, changeLog.data, live, detailStamp]);
  return {
    items, loading, error: failed?.error,
    retry: () => { for (const query of [...needed, ...details, health, errors, runway, verdicts, changeLog]) void query.refetch(); },
    upstreams: upstreams.data, margins: margins.data, health: health.data, runway: runway.data,
  };
}
