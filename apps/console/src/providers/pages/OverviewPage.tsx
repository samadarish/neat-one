import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Activity, AlertCircle, AlertTriangle, ArrowRight, ChevronRight, Coins, Info, ShieldAlert, TrendingUp, X } from 'lucide-react';
import type { HealthStatus } from '@kineticrouter/portal-contract/upstreams';
import { Card, ErrorState, LoadingState, StatCard } from '../../components/Ui';
import { MarginBadge } from '../components/ProviderUi';
import { UpstreamIcon } from '../components/UpstreamIcon';
import { HealthBadge, pct } from '../components/HealthTable';
import { RunwayNote } from '../components/Runway';
import { attentionKinds, useAttention, type Attention, type AttentionKind } from '../lib/attention';
import { balance, multiplier, percent } from '../lib/format';

const GUIDE_KEY = 'kineticrouter-providers-guide';
const steps = [
  { title: 'Add a provider', text: 'Sign in to a panel you buy from. Its groups, prices and balance are read for you.', to: '/admin/providers/list', link: 'Providers' },
  { title: 'Check its prices', text: 'See what each model really costs after your top-ups, and whether the provider is worth using.', to: '/admin/providers/compare', link: 'Prices' },
  { title: 'Choose who serves each model', text: 'Set each provider on, backup or off. The key and the account are made for you, and every change can be undone.', to: '/admin/providers/margins', link: 'My groups' },
  { title: 'Watch it run', text: 'Success rate, speed, caching and errors, for every provider and model.', to: '/admin/providers/health', link: 'Health' },
];

/** The four steps the tabs follow. Shown until dismissed; “How it works” in the header brings it back. */
function Guide() {
  const [params, setParams] = useSearchParams();
  const [hidden, setHidden] = useState(() => { try { return window.localStorage.getItem(GUIDE_KEY) === 'hidden'; } catch { return false; } });
  const asked = params.get('guide') === '1';
  if (hidden && !asked) return null;
  const close = () => {
    try { window.localStorage.setItem(GUIDE_KEY, 'hidden'); } catch { /* Storage can be disabled. */ }
    setHidden(true);
    if (asked) setParams(current => { const copy = new URLSearchParams(current); copy.delete('guide'); return copy; }, { replace: true });
  };
  return <Card className="pd-guide">
    <div className="pd-guide-head"><strong>How this dashboard works</strong><span className="pd-muted">Four steps, in the same order as the tabs.</span>
      <button className="pd-guide-close" onClick={close} aria-label="Hide this guide"><X size={15} /></button></div>
    <ol>{steps.map((step, index) => <li key={step.title}>
      <span className="pd-guide-step">{index + 1}</span>
      <div><strong>{step.title}</strong><span>{step.text}</span><Link className="pd-link" to={step.to}>{step.link} <ChevronRight size={13} /></Link></div>
    </li>)}</ol>
  </Card>;
}

const toneIcon = { danger: AlertCircle, warning: AlertTriangle, info: Info };
const severity: Record<HealthStatus, number> = { down: 0, degraded: 1, healthy: 2, idle: 3 };

function AttentionRow({ item }: { item: Attention }) {
  const Icon = toneIcon[item.tone];
  return <li className={`pd-attn-item ${item.tone}`}>
    <Icon size={16} aria-label={item.tone === 'danger' ? 'Fix now' : item.tone === 'warning' ? 'Check' : 'For your information'} />
    <div><strong>{item.title}</strong><span>{item.detail}</span></div>
    <Link className="pd-link" to={item.to}>{item.action} <ChevronRight size={13} /></Link>
  </li>;
}

export function Overview() {
  const attention = useAttention();
  const [kind, setKind] = useState<AttentionKind | 'all'>('all');
  if (attention.loading) return <LoadingState shape="cards" />;
  if (attention.error) return <ErrorState error={attention.error} retry={attention.retry} />;
  const data = attention.margins!;
  const { total } = data;
  const upstreams = attention.upstreams!;
  const health = attention.health;
  const items = attention.items;
  const urgent = items.filter(item => item.tone === 'danger').length;
  const shown = kind === 'all' ? items : items.filter(item => item.kind === kind);
  const statusOf = (id: string) => health?.providers.find(entry => entry.upstreamId === id);
  const providers = [...upstreams].sort((left, right) => severity[statusOf(left.id)?.status ?? 'idle'] - severity[statusOf(right.id)?.status ?? 'idle'] || left.name.localeCompare(right.name));
  const problems = health ? health.totals.statuses.down + health.totals.statuses.degraded : 0;

  return <>
    <Guide />
    <div className="stats-grid">
      <StatCard label={`Profit · last ${data.days} days`} value={balance(total.profit)} helper={`${balance(total.revenue)} earned − ${balance(total.cost)} paid to providers`} icon={<TrendingUp size={18} />} />
      <StatCard label={`Margin · last ${data.days} days`} value={total.marginPct === null ? '—' : percent(total.marginPct)} helper={total.unknownCostRequests ? `${total.unknownCostRequests.toLocaleString('en-US')} requests with unknown cost left out` : 'Every request priced'} icon={<Coins size={18} />} />
      <StatCard label="Requests that worked · 24 h" value={pct(health?.totals.successPct)} helper={health ? (problems ? `${health.totals.statuses.down} models down · ${health.totals.statuses.degraded} degraded` : 'Every model with traffic is healthy') : 'Reading your Sub2API…'} icon={<Activity size={18} />} />
      <StatCard label="Needs attention" value={String(items.length)} helper={items.length ? `${urgent} to fix now` : 'Nothing to check'} icon={<ShieldAlert size={18} />} />
    </div>

    <div className="pd-overview">
      <Card className="pd-attn">
        <div className="pd-card-head"><div><h2>Needs attention</h2><p>Gathered from every tab, most serious first. Each one links to where you fix it.</p></div></div>
        {items.length > 0 && <div className="pd-chips" role="group" aria-label="Show one kind">
          <button type="button" className={`pd-chip${kind === 'all' ? ' active' : ''}`} aria-pressed={kind === 'all'} onClick={() => setKind('all')}>All<b>{items.length}</b></button>
          {attentionKinds.map(entry => {
            const count = items.filter(item => item.kind === entry.id).length;
            return <button key={entry.id} type="button" className={`pd-chip${kind === entry.id ? ' active' : ''}`} aria-pressed={kind === entry.id} disabled={!count} title={entry.about} onClick={() => setKind(entry.id)}>{entry.label}<b>{count}</b></button>;
          })}
        </div>}
        {items.length === 0 ? <p className="pd-muted pd-pad">Nothing needs checking.</p> : <ul className="pd-attn-list">{shown.map(item => <AttentionRow key={item.key} item={item} />)}</ul>}
      </Card>

      <div className="pd-overview-side">
        <Card className="table-card">
          <div className="pd-card-head"><div><h2>Your groups</h2><p>Last {data.days} days on your Sub2API</p></div><Link className="pd-link" to="/admin/providers/margins">All groups <ArrowRight size={13} /></Link></div>
          <div className="data-table-wrap"><table className="data-table pd-mini-list">
            <thead><tr><th>Group</th><th className="align-right">Margin</th><th className="align-right">Profit</th></tr></thead>
            <tbody>{data.groups.map(group => <tr key={group.group.id}>
              <td><Link className="pd-row-link" to={`/admin/providers/margins#group-${group.group.id}`}><span className="pd-model">{group.group.name}</span><span className="pd-group-mult">{multiplier(group.group.multiplier)}</span></Link></td>
              <td className="align-right"><MarginBadge value={group.realised.marginPct} /></td>
              <td className={`align-right mono${group.realised.profit < 0 ? ' pd-text-danger' : ''}`}>{balance(group.realised.profit)}</td>
            </tr>)}</tbody>
          </table></div>
        </Card>

        <Card className="table-card">
          <div className="pd-card-head"><div><h2>Providers</h2><p>Health over 24 hours, balance, and how long it lasts</p></div><Link className="pd-link" to="/admin/providers/list">All providers <ArrowRight size={13} /></Link></div>
          <div className="data-table-wrap"><table className="data-table pd-mini-list">
            <thead><tr><th>Provider</th><th>Health</th><th className="align-right">Balance</th></tr></thead>
            <tbody>{providers.map(upstream => {
              const status = statusOf(upstream.id);
              return <tr key={upstream.id}>
                <td><Link className="pd-row-link" to={`/admin/providers/${upstream.id}`}><UpstreamIcon upstream={upstream} size={18} /><span className="pd-model">{upstream.name}</span></Link></td>
                <td>{status ? <span className="pd-inline"><HealthBadge status={status.status} /><small className="pd-muted mono">{pct(status.successPct)}</small></span> : <span className="pd-muted">No traffic</span>}</td>
                <td className="align-right"><span className="mono">{balance(upstream.balanceRaw === null ? null : upstream.balanceRaw * upstream.funding.unitsPerRawUnit, upstream.funding.unit)}</span><RunwayNote runway={attention.runway?.find(entry => entry.upstreamId === upstream.id)} /></td>
              </tr>;
            })}</tbody>
          </table></div>
        </Card>
      </div>
    </div>
  </>;
}
