import type { AttentionKind, CompareReport, ErrorReport, GroupModelPrice, HealthReport, MarginReport, OwnBackground, OwnPlatform, OverviewMargins, OverviewOwn, OverviewErrors, OverviewHealth, OverviewVerdict, PriceChange, ProviderVerdict, Runway, Upstream, UpstreamsSummary } from '@kineticrouter/portal-contract/upstreams';
import type { ChangeService } from './changes.js';
import type { OwnService } from './own.js';
import type { UpstreamService } from './service.js';

/** Overview only names accounts with a missing group or unmatched traffic. */
export function overviewOwn({ accounts, background }: OwnPlatform): OverviewOwn {
  return {
    ...(background ? { background } : {}),
    accounts: accounts.filter(({ match, requests }) => match.upstreamId ? !match.group : requests > 0)
      .map(({ name, requests, match: { upstreamId, group, reason } }) => ({ name, requests, match: { upstreamId, group, reason } })),
  };
}

/** Keep every group and its totals, and just the models used for margin alerts. */
export function overviewMargins({ days, total, groups }: MarginReport): OverviewMargins {
  return {
    days, total,
    groups: groups.map(({ group: { id, name, multiplier }, realised: { marginPct, profit }, rows }) => ({
      group: { id, name, multiplier }, realised: { marginPct, profit },
      rows: rows.filter(row => row.coverage === 'none' || (row.coverage === 'full' && row.margin.blended !== null && row.margin.blended < 0))
        .map(({ model, coverage, margin, alternative }) => ({
          model, coverage, margin: { blended: margin.blended },
          alternative: alternative ? { upstreamName: alternative.upstreamName, group: alternative.group, marginPct: alternative.marginPct } : null,
        })),
    })),
  };
}

/** Only send the data displayed on Overview and Providers. In particular, raw
 * error samples, account names and detailed traffic strips stay on their tabs. */
export function overviewHealth(report: HealthReport): OverviewHealth {
  const { requests, failed, successPct, statuses } = report.totals;
  return {
    totals: { requests, failed, successPct, statuses },
    providers: report.providers.map(({ upstreamId, status, successPct }) => ({ upstreamId, status, successPct })),
    rows: report.rows.filter(row => row.reasons.length).map(({ upstreamId, upstreamName, group, model, reasons }) =>
      ({ upstreamId, upstreamName, group, model, reasons })),
  };
}

export function overviewErrors(report: ErrorReport): OverviewErrors {
  return {
    issues: report.issues.filter(issue => issue.urgent).map(({ id, urgent, ongoing, upstreamId, upstreamName, title, message, own, panel, lastAt, action }) =>
      ({ id, urgent, ongoing, upstreamId, upstreamName, title, message, own, panel, lastAt, action })),
  };
}

export function overviewVerdicts(verdicts: ProviderVerdict[]): OverviewVerdict[] {
  return verdicts.map(({ upstreamId, upstreamName, verdict, gainUsd, cheaperFor, fillsGaps, servingFor, lines }) => {
    const top = lines.find(line => line.kind === 'cheaper');
    return { upstreamId, upstreamName, verdict, gainUsd, cheaperFor, fillsGaps, servingFor,
      lines: top ? [{ kind: top.kind, model: top.model, groupName: top.groupName }] : [] };
  });
}

/** A Needs attention item to fix now, by the key and kind the console's Overview gives it. */
export type UrgentItem = { key: string; kind: AttentionKind };

/** What the urgent items are worked out from: the reports the Overview reads, and the change log. */
export type UrgentInput = {
  /** Each provider with its prices: a price with a seller multiplier makes it a marketplace. */
  providers: Array<{ upstream: Upstream; prices: GroupModelPrice[] }>;
  margins: MarginReport;
  compare: CompareReport;
  changes: PriceChange[];
  health: HealthReport;
  errors: ErrorReport;
  runway: Runway[];
  background?: OwnBackground;
  /** Ids of the changes that stopped part-way, whose result is not known, or whose undo stopped. */
  unfinished: string[];
  /** Live mode: Connect items count (demo mode switches Connect off). */
  live: boolean;
  now: number;
};

const DAY_MS = 86_400_000;
const pairKey = (upstreamId: string, group: string, model: string) => `${upstreamId}\u0000${group}\u0000${model}`;

/**
 * The red items of the console's Needs attention list (apps/console
 * …/providers/lib/attention.ts, `buildAttention`), by the same rules and
 * keys, so the section tabs can count them without loading every report. A
 * rule changed there must change here too: test/upstreams-summary.test.ts
 * compares the two.
 */
export function urgentItems(input: UrgentInput): UrgentItem[] {
  const items: UrgentItem[] = [];
  const add = (kind: AttentionKind, key: string) => { items.push({ key, kind }); };
  for (const id of input.unfinished) add('change', `change-${id}`);
  for (const issue of input.errors.issues) if (issue.urgent && issue.ongoing) add('errors', `error-${issue.id}`);
  // A balance that already fails requests counts as its error.
  for (const item of input.runway) if (!item.failingSince && (item.status === 'empty' || item.status === 'critical')) add('balance', `balance-${item.upstreamId}`);
  // Down, once per provider group; a provider down because of an issue you must fix counts once, as that issue.
  const fixable = new Set(input.errors.issues.filter(issue => issue.urgent && issue.ongoing).map(issue => issue.upstreamId));
  const down = new Set<string>();
  for (const row of input.health.rows) for (const reason of row.reasons) {
    if (reason.kind !== 'failing' && reason.kind !== 'low_success') continue;
    const key = `${row.upstreamId}/${row.group}/failing`;
    if (fixable.has(row.upstreamId) || down.has(key)) continue;
    down.add(key);
    add('health', key);
  }
  // Prices: rises in the last 7 days that reach your groups, and silent changes that charge more than the list says
  // (a silent change the logs still charge counts as its charged price; a silent cut is only to check).
  const charged = [...input.compare.rows.flatMap(row => row.sources), ...input.compare.unmatched].filter(source => source.logCheckPct !== undefined);
  const chargedPairs = new Set(charged.map(source => pairKey(source.upstreamId, source.group, source.model)));
  const weekAgo = input.now - 7 * DAY_MS;
  for (const change of input.changes) {
    if (change.average) continue;
    const alerted = change.silent ? !(change.model && chargedPairs.has(pairKey(change.upstreamId, change.group, change.model))) : change.changePct > 0 && change.affects.length > 0 && Date.parse(change.at) >= weekAgo;
    if (alerted && !(change.silent && change.changePct < 0)) add('prices', `change-${change.id}`);
  }
  // Charged more than the price list says, or for what it shows as free. A marketplace's list is a placeholder, so its charges never count.
  const marketplaces = new Set([...input.changes.filter(change => change.average).map(change => change.upstreamId), ...input.providers.filter(provider => provider.prices.some(price => price.seller)).map(provider => provider.upstream.id)]);
  for (const source of charged) {
    if (marketplaces.has(source.upstreamId)) continue;
    if (source.logCheckPct === null || source.logCheckPct! > 0) add('prices', `check-${source.upstreamId}-${source.group}-${source.model}`);
  }
  // Groups selling a model below its complete cost.
  for (const group of input.margins.groups) {
    if (group.rows.some(row => row.coverage === 'full' && row.margin.blended !== null && row.margin.blended < 0)) add('margins', `losing-${group.group.id}`);
  }
  // Browser sign-ins to connect (live mode only), and failed syncs that are not that.
  for (const { upstream } of input.providers) {
    const connect = upstream.auth.method === 'browser_session' && upstream.auth.state === 'needs_connect';
    if (connect && input.live) add('setup', `connect-${upstream.id}`);
    if (upstream.lastSync.status === 'error' && !connect) add('setup', `sync-${upstream.id}`);
  }
  if (input.background && (input.background.stalled || input.background.own === 'failing')) add('setup', 'background');
  return items;
}

/**
 * GET …/summary: the counts every section page shows in its tabs and bar,
 * from the reports kept with the current picture (own.ts summaryReports), so
 * they match what the pages show. Without a read of your Sub2API, only the
 * parts that do not need it.
 */
export async function upstreamsSummary(input: { own: OwnService; service: UpstreamService; changes: ChangeService; live: boolean }): Promise<UpstreamsSummary> {
  const [reports, log] = await Promise.all([input.own.summaryReports(), input.changes.logSummary()]);
  const changeLog = { total: log.total, unfinished: log.unfinished.length };
  if (!reports) {
    const [providers, changes] = await Promise.all([input.service.providers(), input.service.changes()]);
    return { providers: providers.length, urgent: null, health: null, urgentErrors: null, priceChanges: changes.length, own: null, changeLog };
  }
  const statuses = reports.health.totals.statuses;
  return {
    providers: reports.providers.length,
    urgent: urgentItems({ ...reports, unfinished: log.unfinished, live: input.live }),
    health: { down: statuses.down, degraded: statuses.degraded },
    urgentErrors: reports.errors.issues.filter(issue => issue.urgent).length,
    priceChanges: reports.changes.length,
    own: { groups: reports.groups, accounts: reports.accounts.length, needGroup: reports.accounts.filter(account => account.match.upstreamId && !account.match.group).length },
    changeLog,
  };
}
