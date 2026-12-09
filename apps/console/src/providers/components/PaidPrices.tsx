import type { MouseEvent } from 'react';
import type { GroupModelPrice } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { cacheText, channelName, keyName, moveLabel, movePct, moveTitle, pricePair, sellerText, sellerTitle, times, unpaid, windowSpan, type Show } from '../lib/paid';
import { count, dateTime, multiplier, relative } from '../lib/format';

/**
 * What requests really paid for a price: the line under it on Groups & prices
 * (the seller multiplier on a marketplace panel, how many keys paid it), and
 * the dialog it opens with each channel and each key.
 */

/**
 * The second line under a price: "paid ×0.016 (×0.004 – ×0.024)" on a
 * marketplace panel, with the window, channels, official price and group
 * multiplier on hover; "2 keys" when several of your keys paid it. Nothing
 * for a price neither applies to, and no multiplier beside “No requests yet”
 * (`unpaid`). Both open the dialog.
 */
export function PaidLine({ price, groupMultiplier, showListed, onOpen }: {
  price: Pick<GroupModelPrice, 'seller' | 'window' | 'byKey'> & Partial<Pick<GroupModelPrice, 'listedOnly' | 'real'>>; groupMultiplier: number | null | undefined; showListed: Show; onOpen(): void;
}) {
  const seller = unpaid(price) ? undefined : price.seller;
  const keys = price.byKey?.length ?? 0;
  if (!seller && keys < 2) return null;
  const open = (event: MouseEvent) => { event.stopPropagation(); onOpen(); };
  const text = seller ? sellerText(seller) : null;
  return <span className="pd-paid">
    {seller && text && <button type="button" className="pd-paid-button" onClick={open} title={sellerTitle(price, groupMultiplier, showListed)}>
      paid <b className="mono">{text.average}</b>{text.range && <span className="pd-muted mono"> ({text.range})</span>}
    </button>}
    {keys >= 2 && <button type="button" className="pd-paid-button pd-paid-keys" onClick={open} title="What each of your keys at this provider paid for it, each over its own last 4 hours">{count(keys)} keys</button>}
  </span>;
}

/**
 * Who served a price and what each paid: on a marketplace panel the seller
 * channels (their multiplier of the official price, and their share of the
 * requests and of the spend), then each of your keys. Prices follow the
 * page's view; the official price is always the panel's own.
 */
export function PaidModal({ price, upstreamName, groupMultiplier, show, showListed, real, onClose }: {
  price?: GroupModelPrice; upstreamName: string; groupMultiplier: number | null | undefined; show: Show; showListed: Show; real: boolean; onClose(): void;
}) {
  const seller = price?.seller;
  const keys = price?.byKey ?? [];
  const span = price?.window ? windowSpan(price.window) : 'the last 4 hours';
  const range = seller ? sellerText(seller).range : null;
  const anySeller = keys.some(key => key.seller);
  return <Modal open={Boolean(price)} wide title={price ? `${price.model} · ${price.group}` : ''} description={price ? `${upstreamName}: what your requests paid${seller ? ', by seller channel' : ''}${keys.length ? ' and by key' : ''}` : undefined} onClose={onClose}>
    {price && <div className="pd-derivation pd-paid-detail">
      <p>{seller ? `On ${upstreamName} each request is served by a seller channel, at that seller’s own multiplier of the official price. ` : ''}Costs use the average of what your requests paid in {span}, each part weighted by its tokens. {real ? 'Prices per 1M tokens are what you really pay, after your top-ups.' : 'Prices per 1M tokens are the panel’s own, group multiplier included.'}</p>
      {seller && <div className="pd-derivation-facts">
        <div><span>Average multiplier</span><strong className="mono">{times(seller.average)}</strong></div>
        <div><span>Lowest – highest</span><strong className="mono">{range ?? times(seller.min)}</strong></div>
        <div><span>Official price (per 1M)</span><strong className="mono" title={seller.officialFrom === 'catalog' ? 'From your catalog: the logs did not say' : seller.officialFrom === 'logs' ? 'Written into each request’s log' : undefined}>{seller.official ? `${showListed(seller.official.input)}${seller.official.output !== undefined ? ` / ${showListed(seller.official.output)}` : ''}` : 'Not known'}</strong></div>
        <div><span>Requests</span><strong>{count(price.window?.requests ?? seller.requests)}</strong></div>
        <div><span>Group multiplier</span><strong className="mono">{multiplier(groupMultiplier)}</strong></div>
      </div>}
      {seller && <>
        <h3 className="pd-subheading">Channels that served it</h3>
        <div className="data-table-wrap pd-derivation-table"><table className="data-table pd-channels">
          <thead><tr><th>Channel</th><th className="align-right">Price in / out</th><th className="align-right">Multiplier</th><th className="align-right">Share of requests</th><th className="align-right">Share of spend</th><th>Last request</th></tr></thead>
          <tbody>{seller.channels.map(channel => <tr key={`${channel.id ?? ''}\u0000${channel.name ?? ''}`}>
            <td className="mono">{channelName(channel)}</td>
            <td className="align-right mono" title={cacheText(channel.prices, show) || undefined}>{pricePair(channel.prices, show)}</td>
            <td className="align-right mono">{times(channel.multiplier)}</td>
            <td className="align-right mono" title={`${count(channel.requests)} request${channel.requests === 1 ? '' : 's'}`}>{channel.requestShare}%</td>
            <td className="align-right mono">{channel.spendShare}%</td>
            <td title={dateTime(channel.lastAt)}>{relative(channel.lastAt)}</td>
          </tr>)}</tbody>
        </table></div>
      </>}
      {keys.length > 0 && <>
        <h3 className="pd-subheading">By key</h3>
        <div className="data-table-wrap pd-derivation-table"><table className="data-table pd-keys">
          <thead><tr><th>Key</th><th className="align-right">Price in / out</th>{anySeller && <th className="align-right">Paid</th>}<th className="align-right">Requests</th><th>Last request</th><th>4-hour move</th></tr></thead>
          <tbody>{keys.map(key => {
            const paid = key.seller ? sellerText(key.seller) : null;
            const moved = key.move ? movePct(key.move) : null;
            return <tr key={key.key}>
              <td className="mono" title={key.name ? `Key ${key.key} on the panel` : undefined}>{keyName(key)}</td>
              <td className="align-right mono" title={cacheText(key.prices, show) || undefined}>{pricePair(key.prices, show)}</td>
              {anySeller && <td className="align-right mono">{paid ? <>{paid.average}{paid.range && <small className="pd-muted pd-block">{paid.range}</small>}</> : '—'}</td>}
              <td className="align-right mono">{count(key.requests)}</td>
              <td title={dateTime(key.lastAt)}>{key.stale ? `as of ${dateTime(key.lastAt)}` : relative(key.lastAt)}</td>
              <td>{key.move && moved ? <span className={`pd-was ${moved.pct > 0 ? 'up' : 'down'}`} title={moveTitle(key.move, show)}>{moveLabel(key.move)}</span> : <span className="pd-muted">—</span>}</td>
            </tr>;
          })}</tbody>
        </table></div>
        <p className="pd-hint">An upstream account on your Sub2API that uses one of these keys costs at that key’s price; the key each account uses is on My groups → Upstream accounts.</p>
      </>}
    </div>}
  </Modal>;
}
