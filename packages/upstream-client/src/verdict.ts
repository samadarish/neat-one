import type { MarginReport, MarginRow, PriceComponents, ProviderVerdict, VerdictLine } from '@kineticrouter/portal-contract/upstreams';
import { unknownCostOf } from './margins.js';

/**
 * Is a provider worth using? For every model your groups sell that it also
 * sells: its cheapest group against what serves that model now, and what the
 * last days of that model's traffic would have saved had it been bought here
 * at today's prices. Built from the margin report, so it moves with every
 * routing choice you make.
 */
export type VerdictProvider = { upstreamId: string; upstreamName: string; prices: number };

/** What a model's traffic costs at per-1M prices (or a per-call price). */
function trafficCost(traffic: MarginRow['traffic'], prices: PriceComponents | null): number | null {
  if (!prices) return null;
  if (prices.perRequest !== undefined) return prices.perRequest * traffic.requests;
  if (prices.input === undefined || prices.output === undefined) return null;
  return (traffic.inputTokens * prices.input + traffic.outputTokens * prices.output
    + traffic.cacheReadTokens * (prices.cacheRead ?? prices.input) + traffic.cacheWriteTokens * (prices.cacheWrite ?? prices.input)) / 1e6;
}

const order: Record<VerdictLine['kind'], number> = { cheaper: 0, fills_gap: 1, serving: 2, dearer: 3, no_price: 4 };
export const CHEAPER_BY = 0.02;

export function providerVerdicts(report: MarginReport, providers: VerdictProvider[]): ProviderVerdict[] {
  return providers.map(provider => {
    const lines: VerdictLine[] = [];
    for (const group of report.groups) for (const row of group.rows) {
      // Its groups that sell this model, cheapest first (unpriced last).
      // A provider group that said it does not serve the model does not count for or against the provider.
      const options = row.options.filter(option => option.upstreamId === provider.upstreamId && !option.notServed);
      if (!options.length) continue;
      const best = options.find(option => option.realBlended !== null) ?? options[0]!;
      const perCall = row.billing === 'per_request';
      const nowCost = perCall ? row.cost?.perRequest ?? null : row.costBlended;
      // The group of this provider that serves the model now, if one does.
      const serving = options.find(option => row.sources.some(source => source.upstreamId === option.upstreamId && source.group === option.group && source.share > 0));
      // Worth a line of its own only when it beats today's cost by 2% or more: less than that is noise.
      const better = best.realBlended !== null && (nowCost === null || best.realBlended < nowCost * (1 - CHEAPER_BY)) && best.group !== (serving && nowCost !== null && row.sources.filter(source => source.share > 0).length === 1 ? serving.group : undefined);
      const kind: VerdictLine['kind'] = best.realBlended === null ? 'no_price'
        : better ? (nowCost === null ? 'fills_gap' : 'cheaper')
        : serving ? 'serving' : 'dearer';
      // A line that says "serving" shows the group that serves, not another one it could move to.
      const shown = kind === 'serving' ? serving! : best;
      const costNow = trafficCost(row.traffic, row.cost), costHere = trafficCost(row.traffic, shown.real);
      const gain = costNow === null || costHere === null ? null : round(costNow - costHere);
      // What serves it now, shown with no margin while part of its cost is not known yet (as the change previews do).
      const { unknownCost, unknownShare } = unknownCostOf(row);
      const nowKnown = !unknownCost.length && !unknownShare;
      lines.push({
        groupId: group.group.id, groupName: group.group.name, model: row.model, billing: row.billing,
        providerGroup: shown.group,
        kind, cost: shown.realBlended, marginPct: shown.marginPct,
        now: {
          cost: nowKnown ? nowCost : null, marginPct: nowKnown ? row.margin.blended : null,
          servedBy: row.sources.filter(source => source.share > 0).map(source => `${source.upstreamName} · ${source.group}`),
          ...(nowKnown ? {} : { unknownCost, ...(unknownShare ? { unknownShare } : {}) }),
        },
        requests: row.traffic.requests, gainUsd: kind === 'cheaper' ? Math.max(0, gain ?? 0) : gain, account: shown.account,
      });
    }
    lines.sort((left, right) => order[left.kind] - order[right.kind] || (right.gainUsd ?? 0) - (left.gainUsd ?? 0) || left.groupName.localeCompare(right.groupName) || left.model.localeCompare(right.model));
    const count = (kind: VerdictLine['kind']) => lines.filter(line => line.kind === kind).length;
    // Pricing a model nothing else prices only counts in its favour when that price leaves a margin.
    const cheaperFor = count('cheaper'), servingFor = count('serving'), fillsGaps = lines.filter(line => line.kind === 'fills_gap' && (line.marginPct ?? 0) > 0).length;
    const verdict: ProviderVerdict['verdict'] = !lines.length ? (provider.prices ? 'no_match' : 'unknown')
      : lines.every(line => line.kind === 'no_price') ? 'unknown'
      : cheaperFor || fillsGaps ? 'worth_it'
      : servingFor ? 'in_use' : 'no_gain';
    return {
      upstreamId: provider.upstreamId, upstreamName: provider.upstreamName, verdict, days: report.days,
      cheaperFor, fillsGaps, servingFor,
      gainUsd: round(lines.filter(line => line.kind === 'cheaper').reduce((sum, line) => sum + (line.gainUsd ?? 0), 0)),
      lines, cautions: [],
    };
  });
}

const round = (value: number) => Math.round(value * 10_000) / 10_000;
