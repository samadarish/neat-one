import { Link } from 'react-router-dom';
import { Clock4, EyeOff, ScrollText, Server, TrendingDown, TrendingUp } from 'lucide-react';
import type { PriceChange, PriceComponents } from '@kineticrouter/portal-contract/upstreams';
import { Badge, EmptyState } from '../../components/Ui';
import { UpstreamIconById } from './UpstreamIcon';
import { amount, dateTime, multiplier, percent, relative } from '../lib/format';
import { keyName } from '../lib/paid';

function priceText(prices: PriceComponents, unit: 'USD' | 'CNY'): string {
  if (prices.perRequest !== undefined) return `${amount(prices.perRequest, unit)} per call`;
  return [prices.input !== undefined && `in ${amount(prices.input, unit)}`, prices.output !== undefined && `out ${amount(prices.output, unit)}`].filter(Boolean).join(' · ');
}

/**
 * Multiplier and price changes, newest first. A rise is red (it costs you more),
 * a cut is green. "Silent" means the logs show the new price but the panel's
 * own price list still shows the old one. On a marketplace panel a change is a
 * move of one key's 4-hour average for a model (`average`): seen in "4-hour
 * average", with the key under the model and the seller multiplier's move
 * under the prices.
 */
export function ChangesTable({ changes, showProvider = true }: { changes: PriceChange[]; showProvider?: boolean }) {
  if (!changes.length) return <EmptyState title="No changes found" description="No multiplier or price changes in the syncs and logs read so far." />;
  return <div className="data-table-wrap"><table className="data-table pd-changes">
    <thead><tr>
      <th>When</th>{showProvider && <th>Provider</th>}<th>Group</th><th>Model</th><th>Change</th><th className="align-right">%</th><th>Seen in</th><th>Your groups affected</th>
    </tr></thead>
    <tbody>{changes.map(change => {
      const up = change.changePct > 0;
      return <tr key={change.id} title={change.note}>
        <td><span>{relative(change.at)}</span><small className="pd-muted pd-block">{dateTime(change.at)}</small></td>
        {showProvider && <td><Link className="pd-provider-link" to={`/admin/providers/${change.upstreamId}`}><UpstreamIconById id={change.upstreamId} name={change.upstreamName} />{change.upstreamName}</Link></td>}
        <td><span className="pd-group">{change.group}</span></td>
        <td>{change.model ? <span className="mono">{change.model}</span> : <span className="pd-muted">Whole group</span>}
          {change.average?.key && <small className="pd-muted pd-block" title="Each key’s requests are averaged on their own">{keyName(change.average.key)}</small>}</td>
        <td className="pd-change-cell">{change.change.kind === 'multiplier'
          ? <span className="mono">{multiplier(change.change.from)} → <b>{multiplier(change.change.to)}</b></span>
          : <span className="mono">{priceText(change.change.from, change.change.unit)}<br /><b>→ {priceText(change.change.to, change.change.unit)}</b> <small className="pd-muted">per 1M</small></span>}
          {change.average?.multiplier && <small className="pd-muted pd-block mono" title="The sellers’ average multiplier of the official price">seller {multiplier(change.average.multiplier.from)} → {multiplier(change.average.multiplier.to)}</small>}</td>
        <td className="align-right"><span className={`pd-change-pct ${up ? 'up' : 'down'}`}>{up ? <TrendingUp size={13} /> : <TrendingDown size={13} />}{percent(change.changePct)}</span></td>
        <td><span className="pd-evidence">
          {change.evidence.includes('sync') && <Badge><Server size={11} /> Price list</Badge>}
          {change.average
            ? <span title={`Average of what requests paid in the 4 hours from ${dateTime(change.at)}, against the 4 hours before with requests: ${change.average.requests.before} requests before, ${change.average.requests.after} after.`}><Badge tone="info"><Clock4 size={11} /> 4-hour average</Badge></span>
            : change.evidence.includes('logs') && <Badge tone="info"><ScrollText size={11} /> Logs</Badge>}
          {change.silent && <Badge tone="danger"><EyeOff size={11} /> Silent</Badge>}
        </span></td>
        <td>{change.affects.length ? change.affects.map(affected => <span key={affected.groupId} className="pd-served-chip pd-chip-sm">{affected.groupName}<b>{affected.share}%</b></span>) : <span className="pd-muted">None</span>}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}
