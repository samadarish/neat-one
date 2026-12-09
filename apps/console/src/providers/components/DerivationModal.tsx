import type { ChargedPrice, Currency, GroupModelPrice, PriceComponents, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { predictCharge } from '@kineticrouter/upstream-client';
import { Modal } from '../../components/Modal';
import { LoadingState, ErrorState } from '../../components/Ui';
import { useLogs } from '../lib/upstreams';
import { amount, count, dateTime, multiplier, percent } from '../lib/format';
import { channelName, keyName, reachedBack, windowSentence, windowSpan } from '../lib/paid';
import { chargedGap } from './ProviderUi';

const explanations = {
  log_ratios: 'The panel wrote its pricing factors into each request’s log. Input per 1M = model ratio × $2 × group ratio; output, cache read and cache write are the input price × their own ratios.',
  log_costs: 'Each log breaks its charge into input, output and cache costs before the multiplier. Each price is that component’s cost ÷ its tokens × the multiplier the request was charged at.',
  least_squares: 'The logs carry no pricing factors, so the price of each component was fitted to what every request was charged, then rounded to the simplest figures that explain the logs just as well.',
  insufficient: 'Not enough billed requests yet to work out this price.',
} as const;

const methods = {
  log_ratios: 'Exact, from log factors',
  log_costs: 'Exact, from log cost breakdown',
  least_squares: 'Fitted to charges',
  insufficient: 'Not enough logs',
  scaled: 'Listed price × the median difference',
} as const;

/** The part a scaled part moved with, as the engine picks it: the first the logs give that the list prices above zero. */
const BASES = ['input', 'output', 'perRequest'] as const;

/** How the charged price was read from the logs, in a sentence. A scaled price's note says why it is scaled. */
const chargedHow: Record<ChargedPrice['method'], string> = {
  log_ratios: 'The logs carry the panel’s pricing factors, so the charged price is read from them exactly.',
  log_costs: 'The logs break each charge into input, output and cache costs, so the charged price is read from them exactly.',
  least_squares: 'The charged price was fitted to what each request was charged.',
  scaled: '',
};

const LABELS: Record<keyof PriceComponents, string> = { input: 'input', output: 'output', cacheRead: 'cache read', cacheWrite: 'cache write', perRequest: 'per call' };

/**
 * How a price was worked out from logs, with every log it used and how well the
 * price explains it. For a listed price the logs disagree with: the listed
 * price, what the logs charge (the price every cost uses), how that was read,
 * and each request against the listed price.
 */
export function DerivationModal({ price, upstreamName, onClose, currency = 'USD', scale = 1 }: { price?: GroupModelPrice; upstreamName: string; onClose(): void; currency?: Currency; scale?: number }) {
  const show = (value: number | null | undefined) => amount(value === null || value === undefined ? value : value * scale, currency);
  const line = (prices: PriceComponents, unknown: Array<keyof PriceComponents> = []) => {
    const value = (key: keyof PriceComponents) => unknown.includes(key) ? 'unknown' : show(prices[key]);
    const has = (key: keyof PriceComponents) => prices[key] !== undefined || unknown.includes(key);
    return has('perRequest') ? `${value('perRequest')} per call` : [`in ${value('input')}`, `out ${value('output')}`, has('cacheRead') && `cache read ${value('cacheRead')}`, has('cacheWrite') && `cache write ${value('cacheWrite')}`].filter(Boolean).join(' · ');
  };
  const logs = useLogs(price?.upstreamId ?? '', { group: price?.group, model: price?.model }, Boolean(price));
  const charged = price?.charged;
  const derivation = price?.derivation;
  const listed = price?.listed;
  // A part the logs did not give moves with the first part they did give: its name and how far it moved.
  const movedWith = charged && listed && charged.method !== 'scaled' ? BASES.find(key => !charged.scaled.includes(key) && charged.prices[key] !== undefined && (listed[key] ?? 0) > 0) : undefined;
  const moved = movedWith && charged && listed ? (charged.prices[movedWith]! / listed[movedWith]! - 1) * 100 : null;
  // A marketplace's list is a placeholder: its price is the average of what the requests paid, each request checked against that.
  const market = Boolean(price?.seller);
  const description = !price ? undefined : market ? `${upstreamName}: what your requests really paid` : charged ? `${upstreamName}: what the panel lists, and what its logs really charge` : `${upstreamName}: how this price was worked out from the panel’s usage logs`;
  const windowFact = price?.window && <div><span>Requests behind it</span><strong title={windowSentence(price.window)}>{count(price.window.requests)}{price.window.stale ? `, to ${dateTime(price.window.to)}` : reachedBack(price.window) ? `, since ${dateTime(price.window.from)}` : ', last 4 hours'}</strong></div>;
  const table = (used: Set<string>, against: PriceComponents | null | undefined, heading: string, measure: (charged: number, predicted: number) => number | null) => <>
    <h3 className="pd-subheading">Logs for this model in this group</h3>
    {logs.isLoading ? <LoadingState shape="table" /> : logs.isError ? <ErrorState error={logs.error} retry={() => void logs.refetch()} /> : <LogTable items={logs.data!.items} used={used} against={against} heading={heading} measure={measure} show={show} />}
  </>;
  return <Modal open={Boolean(price)} wide title={price ? `${price.model} · ${price.group}` : ''} description={description} onClose={onClose}>
    {price && market && charged && <div className="pd-derivation">
      <p>On this marketplace every request can cost a different amount: each is served by a seller channel at its own multiplier of the official price. So the price is the average of what your requests paid in {price.window ? `${windowSpan(price.window)} (${count(price.window.requests)} requests)` : 'the last 4 hours'}, each part weighted by its tokens. Its price list is a placeholder and is not used.</p>
      <div className="pd-derivation-facts">
        <div><span>Paid on average (per 1M)</span><strong className="mono">{line(charged.prices, charged.unknown)}</strong></div>
        {windowFact}
        {price.seller && <div><span>Seller multiplier</span><strong className="mono">{price.seller.average === null ? '×—' : multiplier(price.seller.average)}</strong></div>}
        <div><span>Largest difference</span><strong>±{charged.maxErrorPct}%</strong></div>
      </div>
      {charged.note && <div className="info-banner inline"><div><span>{charged.note}</span></div></div>}
      {table(new Set(charged.logIds), charged.prices, 'At the average', (paid, predicted) => (paid - predicted) / paid * 100)}
    </div>}
    {price && !market && charged && listed && <div className="pd-derivation">
      <p>{charged.listedSince
        ? `The price changed on ${dateTime(charged.listedSince)}, and the requests since then pay the listed price. Costs and margins use the average of what the last 4 hours paid, so they reach the new price once the earlier requests leave those 4 hours.`
        : <>{charged.diffPct === null
          ? `The panel lists this as free, but its own logs charge for it, across ${price.logCheck?.samples ?? charged.samples} requests.`
          : `The panel lists this price, but its own logs charge ${chargedGap(charged.diffPct)} (the median across ${price.logCheck?.samples ?? charged.samples} requests).`} Costs and margins use what the logs charge. {chargedHow[charged.method]}</>}</p>
      <div className="pd-derivation-facts">
        <div><span>Listed (per 1M)</span><strong className="mono">{line(listed)}</strong></div>
        <div><span>Logs charge (per 1M)</span><strong className="mono">{line(charged.prices, charged.unknown)}</strong></div>
        <div><span>Worked out</span><strong>{methods[charged.method]}</strong></div>
        <div><span>Logs used</span><strong>{charged.samples}</strong></div>
        {windowFact}
        <div><span>Largest difference</span><strong>±{charged.maxErrorPct}%</strong></div>
      </div>
      {charged.method !== 'scaled' && charged.scaled.length > 0 && movedWith && <div className="info-banner inline"><div><span>
        {sentence(charged.scaled.map(key => LABELS[key]).join(', '))}: not given by these logs, so {charged.scaled.length === 1 ? 'it moves' : 'they move'} with the {LABELS[movedWith]} price: the listed price {percent(moved)}.
      </span></div></div>}
      {charged.note && <div className="info-banner inline"><div><span>{charged.note}</span></div></div>}
      {table(new Set(charged.logIds), listed, 'At listed price', (paid, predicted) => predicted > 0 ? (paid - predicted) / predicted * 100 : null)}
    </div>}
    {price && !charged && derivation && <div className="pd-derivation">
      <p>{explanations[derivation.method]}{price.window?.method === 'average' ? ' Each part is the average of what the requests paid, weighted by its tokens.' : ''}</p>
      <div className="pd-derivation-facts">
        <div><span>Method</span><strong>{methods[derivation.method]}</strong></div>
        <div><span>Logs used</span><strong>{derivation.samples}</strong></div>
        {windowFact}
        {'maxErrorPct' in derivation && <div><span>Largest difference</span><strong>±{derivation.maxErrorPct}%</strong></div>}
        {listed && <div><span>Price found (per 1M)</span><strong className="mono">{line(listed)}</strong></div>}
      </div>
      {derivation.note && <div className="info-banner inline"><div><span>{derivation.note}</span></div></div>}
      {table(new Set(derivation.logIds), listed, 'At this price', (paid, predicted) => (paid - predicted) / paid * 100)}
    </div>}
  </Modal>;
}

/** A marketplace log's own facts: its seller multiplier and input price, its channel and its key. */
function marketText(log: UsageLog, show: (value: number | null | undefined) => string): string {
  const market = log.marketplace;
  return [
    market?.multiplier !== undefined && `seller ${multiplier(market.multiplier)}`,
    market?.prices?.input !== undefined && `in ${show(market.prices.input)}`,
    market?.prices?.output !== undefined && `out ${show(market.prices.output)}`,
    log.channel && channelName({ id: log.channel.id ?? null, name: log.channel.name ?? null }),
    log.key && (log.key.id || log.key.name) && keyName({ key: log.key.id ?? log.key.name!, name: log.key.name ?? null }),
  ].filter(Boolean).join(', ');
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Each log, what a price would have charged for it, and the difference. Logs a price did not use are dimmed. */
function LogTable({ items, used, against, heading, measure, show }: {
  items: UsageLog[]; used: Set<string>; against: PriceComponents | null | undefined; heading: string;
  measure(charged: number, predicted: number): number | null; show(value: number | null | undefined): string;
}) {
  return <div className="data-table-wrap pd-derivation-table">
    <table className="data-table">
      <thead><tr><th>Time</th><th className="align-right">Input</th><th className="align-right">Output</th><th className="align-right">Cache read</th><th className="align-right">Cache write</th><th className="align-right">Charged</th><th className="align-right">{heading}</th><th className="align-right">Difference</th><th>Factors in log</th></tr></thead>
      <tbody>{items.map(log => {
        const predicted = against ? predictCharge(log, against) : null;
        const difference = predicted !== null && log.chargedQuotaUsd > 0 ? measure(log.chargedQuotaUsd, predicted) : null;
        return <tr key={log.id} className={used.has(log.id) ? '' : 'pd-row-muted'} title={used.has(log.id) ? undefined : 'Not used: billed at an earlier price'}>
          <td>{dateTime(log.at)}</td>
          <td className="align-right mono">{count(log.inputTokens)}</td><td className="align-right mono">{count(log.outputTokens)}</td>
          <td className="align-right mono">{count(log.cacheReadTokens)}</td><td className="align-right mono">{count(log.cacheWriteTokens)}</td>
          <td className="align-right mono">{show(log.chargedQuotaUsd)}</td>
          <td className="align-right mono">{predicted === null ? '—' : show(predicted)}</td>
          <td className={`align-right mono ${difference !== null && Math.abs(difference) > 1 ? 'pd-text-warning' : 'pd-muted'}`}>{difference === null ? '—' : Math.abs(difference) < 0.005 ? '0.00%' : `${difference > 0 ? '+' : '−'}${Math.abs(difference).toFixed(2)}%`}</td>
          <td className="mono pd-muted">{[log.ratios ? Object.entries(log.ratios).map(([key, value]) => `${key} ${Number(value!.toPrecision(5))}`).join(', ') + (log.ratiosRounded ? ' (rounded)' : '') : log.componentCosts ? `costs × ${log.multiplier}` : '', marketText(log, show)].filter(Boolean).join(' · ') || '—'}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
