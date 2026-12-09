import { useEffect, useState } from 'react';
import { ArrowRight, Info, Route, SlidersHorizontal } from 'lucide-react';
import type { GroupModelPrice, MarginGroup, MarginRow, PriceComponents, UpstreamDetail } from '@kineticrouter/portal-contract/upstreams';
import { blended, modelKey, marginPct, unknownCostNames } from '@kineticrouter/upstream-client';
import { Modal } from '../../components/Modal';
import { Badge, ErrorState, LoadingState } from '../../components/Ui';
import { MarginBadge, SourceBadge, StateTabs, changedToListTitle, chargedAgainstList, unknownParts } from './ProviderUi';
import { PriceHistoryView } from './PriceHistoryView';
import { useMargins, useOwn } from '../lib/upstreams';
import { amount, money, multiplier, unknownCostText, usd } from '../lib/format';

type Component = 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'perRequest';
const LABELS: Record<Component, string> = { input: 'Input', output: 'Output', cacheRead: 'Cache read', cacheWrite: 'Cache write', perRequest: 'Per call' };
const priceSourceText = { group: 'your group’s own price', channel: 'your channel’s price', catalogue: 'the catalogue price' } as const;

function components(...prices: Array<PriceComponents | null | undefined>): Component[] {
  return (['input', 'output', 'cacheRead', 'cacheWrite', 'perRequest'] as const).filter(component => prices.some(price => price?.[component] !== undefined));
}

/**
 * One provider price, taken apart: what the panel charges and what it really
 * costs you, next to what each of your groups charges a customer for the same
 * model, and the margin.
 */
export function PriceCompareModal({ price, data, onClose, onChoose }: { price?: GroupModelPrice; data: UpstreamDetail; onClose(): void; onChoose?(group: MarginGroup, row: MarginRow): void }) {
  const margins = useMargins();
  const own = useOwn();
  const [tab, setTab] = useState<'history' | 'details'>('history');
  useEffect(() => { if (price) setTab('history'); }, [price?.group, price?.model]); // eslint-disable-line react-hooks/exhaustive-deps
  const upstream = data.upstream;
  const unit = upstream.funding.unit;
  const scale = upstream.funding.unitsPerRawUnit;
  const groupMultiplier = price ? data.groups.find(group => group.name === price.group)?.multiplier ?? null : null;
  // When the panel's logs disagree with its list, the real cost is what they charge.
  const charged = price?.charged;
  const sameModel = (model: string, catalogModelId: string | null) => price ? (price.catalogModelId ? catalogModelId === price.catalogModelId : modelKey(model) === modelKey(price.model)) : false;
  const yours = margins.data?.groups.flatMap(group => group.rows.filter(row => sameModel(row.model, row.catalogModelId)).map(row => ({ group, row }))) ?? [];

  return <Modal open={Boolean(price)} wide title={price ? `${price.model} · ${upstream.name} ${price.group}` : ''} description="How this price has moved, and what this provider charges next to what your groups charge." onClose={onClose}>
    {price && <StateTabs label="Price views" value={tab} onChange={setTab} items={[{ id: 'history', label: 'Price history' }, { id: 'details', label: 'Price details' }]} />}
    {price && tab === 'history' && <div className="pd-compare-detail"><PriceHistoryView upstreamId={upstream.id} group={price.group} model={price.model} /></div>}
    {price && tab === 'details' && <div className="pd-compare-detail">
      <section>
        <div className="pd-compare-head">
          <h3>What {upstream.name} charges you</h3>
          <SourceBadge price={price} upstreamName={upstream.name} />
        </div>
        {!price.listed ? <p className="pd-muted">No price is known for this model in this group yet. Use <b>Test prices</b> on this page to find it.</p> : <>
          <table className="pd-mini-table pd-calc-table">
            <thead><tr><th>Per 1M tokens</th><th className="align-right">Panel base price</th><th className="align-right">× group {price.group}</th><th className="align-right">{charged || price.listedOnly ? '= Panel lists' : '= Panel charges'}</th>{charged && <th className="align-right">{price.seller ? 'Paid, 4-hour average' : 'Its logs charge'}</th>}<th className="align-right">× your top-up cost</th><th className="align-right">= Real cost</th></tr></thead>
            <tbody>{components(price.listed, charged?.prices).map(component => {
              const listed = price.listed![component];
              const base = groupMultiplier && listed !== undefined ? listed / groupMultiplier : null;
              const logs = charged?.prices[component];
              return <tr key={component}>
                <td>{LABELS[component]}</td>
                <td className="align-right mono">{base === null ? '—' : amount(base * scale, unit)}</td>
                <td className="align-right mono">{multiplier(groupMultiplier)}</td>
                <td className="align-right mono">{amount(listed === undefined ? undefined : listed * scale, unit)}</td>
                {charged && <td className="align-right mono">{amount(logs === undefined ? undefined : logs * scale, unit)}</td>}
                <td className="align-right mono">{usd(upstream.usdPerUnit)} per {unit === 'CNY' ? '¥' : '$'}1</td>
                <td className="align-right mono"><b>{usd(price.real?.[component])}</b></td>
              </tr>;
            })}</tbody>
          </table>
          {charged && <p className="pd-hint">{price.seller
            ? `${upstream.name} is a marketplace: every request can cost a different amount, so the real cost is the average of what your requests paid in the last 4 hours. Its price list is a placeholder.`
            : charged.listedSince ? changedToListTitle(charged.listedSince)
            : <>{upstream.name}’s own logs {chargedAgainstList(charged.diffPct)}, across {price.logCheck?.samples ?? charged.samples} requests, so the real cost is worked out from what the logs charge.</>}{charged.unknown?.length ? ` ${unknownParts(charged.unknown)}` : ''}</p>}
          <p className="pd-hint">Your top-ups on {upstream.name}: {upstream.funding.purchases.map(purchase => `${money(purchase.paid)} → ${unit === 'CNY' ? '¥' : '$'}${purchase.received.toLocaleString('en-US')}`).join(', ')}, so each {unit === 'CNY' ? '¥' : '$'}1 of balance cost you {usd(upstream.usdPerUnit)}.</p>
        </>}
      </section>

      <section>
        <div className="pd-compare-head"><h3>What you charge for {price.model}</h3>{margins.data && <span className="pd-muted">1 credit = $1 of balance · {money(margins.data.sell.paid)} buys {margins.data.sell.credits} credits = <b>{usd(margins.data.revenuePerCredit)}</b> per credit</span>}</div>
        {margins.isLoading || own.isLoading ? <LoadingState shape="list" /> : margins.isError ? <ErrorState error={margins.error} /> : yours.length === 0
          ? <p className="pd-muted">None of your Sub2API groups sell this model yet.</p>
          : yours.map(({ group, row }) => <YourGroup key={group.group.id} group={group} row={row} price={price} upstreamName={upstream.name} onChoose={onChoose ? () => onChoose(group, row) : undefined} share={own.data?.groups.find(item => item.id === group.group.id)?.routing.sources.find(source => source.upstreamId === upstream.id && source.group === price.group)?.share ?? null} revenuePerCredit={margins.data!.revenuePerCredit} blend={margins.data!.blend} />)}
      </section>

      <div className="info-banner inline pd-calc-note"><Info size={15} /><div>
        <strong>How your price for each group is worked out</strong>
        <span>Your Sub2API takes the model’s base price (per 1M tokens, in $) from the group’s own price, else its channel’s price, else the catalogue. It multiplies that by the group’s multiplier, which gives the credits a customer is charged. Each credit is $1 of balance that cost the customer {margins.data ? usd(margins.data.revenuePerCredit) : '$0.075'}, so credits × {margins.data ? usd(margins.data.revenuePerCredit) : '$0.075'} is what you earn. Margin = (earn − real cost) ÷ earn.</span>
      </div></div>
    </div>}
  </Modal>;
}

function YourGroup({ group, row, price, upstreamName, share, revenuePerCredit, blend, onChoose }: {
  group: MarginGroup; row: MarginGroup['rows'][number]; price: GroupModelPrice; upstreamName: string; share: number | null; revenuePerCredit: number; blend: { input: number; output: number }; onChoose?(): void;
}) {
  const own = group.group.multiplier;
  const cost = price.real;
  const earnBlended = blended(row.revenue, blend), costBlended = price.billing === 'token' ? blended(cost, blend) : null;
  return <div className="pd-your-group">
    <div className="pd-your-group-head">
      <span className="pd-group">{group.group.name}</span><span className="pd-group-mult">{multiplier(own)}</span>
      <span className="pd-muted">base price from {priceSourceText[row.priceSource]}</span>
      {share !== null ? <Badge tone="info"><Route size={11} /> {upstreamName} {price.group} serves {share}% of this group</Badge> : <Badge>Not routed here today</Badge>}
      <span className="pd-your-group-margin">Blended {blend.input}:{blend.output} margin with this source <MarginBadge value={marginPct(earnBlended, costBlended)} />
        {onChoose && <button className="button button-secondary pd-button-sm" onClick={onChoose} title={`Choose which providers serve ${row.model} in ${group.group.name}`}><SlidersHorizontal size={13} /> Choose providers</button>}</span>
    </div>
    <table className="pd-mini-table pd-calc-table">
      <thead><tr><th>Per 1M tokens</th><th className="align-right">Your base price</th><th className="align-right">× {multiplier(own)}</th><th className="align-right">= Customer pays</th><th className="align-right">× {usd(revenuePerCredit)}</th><th className="align-right">= You earn</th><th className="align-right">This source costs</th><th className="align-right">Margin</th></tr></thead>
      <tbody>{components(row.credits, cost).map(component => {
        const credits = row.credits[component];
        const earn = row.revenue[component];
        return <tr key={component}>
          <td>{LABELS[component]}</td>
          <td className="align-right mono">{credits === undefined ? '—' : usd(credits / own)}</td>
          <td className="align-right mono pd-muted">{multiplier(own)}</td>
          <td className="align-right mono">{credits === undefined ? '—' : `${Number(credits.toPrecision(4))} credits`}</td>
          <td className="align-right mono pd-muted">{usd(revenuePerCredit)}</td>
          <td className="align-right mono"><b>{usd(earn)}</b></td>
          <td className="align-right mono">{usd(cost?.[component])}</td>
          <td className="align-right"><MarginBadge value={marginPct(earn, cost?.[component])} /></td>
        </tr>;
      })}</tbody>
    </table>
    {row.costBlended !== null && share === null && <p className="pd-hint">Today this group is served by {group.group.routing.sources.map(source => `${source.upstreamName} ${source.group}`).join(', ') || 'no known provider'}{row.coverage === 'partial' ? ` (${unknownCostText(unknownCostNames(row), row.unknownShare > 0)})` : `, at a blended margin of ${row.margin.blended === null ? '—' : `${row.margin.blended}%`}`}. <ArrowRight size={11} /> Routing it to {upstreamName} {price.group} would make it {marginPct(earnBlended, costBlended) ?? '—'}%.</p>}
  </div>;
}
