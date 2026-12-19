import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Activity, AlertCircle, AlertTriangle, ArrowRight, ChevronRight, Coins, EyeOff, Info, RotateCcw, TrendingUp, Wallet, X } from 'lucide-react';
import type { HealthStatus } from '@kineticrouter/portal-contract/upstreams';
import { Card, ErrorState, LoadingState, StatCard } from '../../components/Ui';
import { MarginBadge } from '../components/ProviderUi';
import { UpstreamIcon } from '../components/UpstreamIcon';
import { HealthBadge, pct } from '../components/HealthTable';
import { RunwayNote, runwayNeedsTopUp } from '../components/Runway';
import { attentionKinds, useAttention, type Attention, type AttentionKind } from '../lib/attention';
import { balance, multiplier, percent } from '../lib/format';

const GUIDE_KEY = 'kineticrouter-providers-guide';
const steps = [
  { title: 'Add a provider', text: 'Connect a panel to sync its groups, prices and balance.', to: '/admin/providers/list', link: 'Providers' },
  { title: 'Compare costs', text: 'Check each model’s cost after top-ups against your selling price.', to: '/admin/providers/compare', link: 'Prices' },
  { title: 'Set routing', text: 'Choose primary and backup providers. Preview account and key changes before applying.', to: '/admin/providers/margins', link: 'My groups' },
  { title: 'Check health', text: 'Review success rates, speed, cache hits and errors by model.', to: '/admin/providers/health', link: 'Health' },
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
    <div className="pd-guide-head"><strong>How this dashboard works</strong>
      <button className="pd-guide-close" onClick={close} aria-label="Hide this guide"><X size={15} /></button></div>
    <ol>{steps.map((step, index) => <li key={step.title}>
      <span className="pd-guide-step">{index + 1}</span>
      <div><strong>{step.title}</strong><span>{step.text}</span><Link className="pd-link" to={step.to}>{step.link} <ChevronRight size={13} /></Link></div>
    </li>)}</ol>
  </Card>;
}

const toneIcon = { danger: AlertCircle, warning: AlertTriangle, info: Info };
const severity: Record<HealthStatus, number> = { down: 0, degraded: 1, healthy: 2, idle: 3 };
/** How many providers the Overview lists; the rest are a link away. */
const OVERVIEW_PROVIDERS = 8;

const HIDDEN_KEY = 'kineticrouter-providers-hidden-attention';
const HIDE_FOR_MS = 7 * 86_400_000;
type Hidden = Record<string, { until: number; tone: Attention['tone'] }>;
const toneRank: Record<Attention['tone'], number> = { info: 0, warning: 1, danger: 2 };

/**
 * Items of Needs attention you have seen and chose to hide for a week (12 Dec
 * 2026), kept in this browser. Red ones are never hidden, and a hidden one
 * comes back as soon as it gets worse (blue to amber) or the week is over.
 */
function useHiddenAttention(items: Attention[]) {
  const [hidden, setHidden] = useState<Hidden>(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? '{}') as Hidden;
      const now = Date.now();
      return Object.fromEntries(Object.entries(stored).filter(([, entry]) => entry && typeof entry.until === 'number' && entry.until > now && entry.tone in toneRank));
    } catch { return {}; }
  });
  const save = (next: Hidden) => {
    setHidden(next);
    try { window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(next)); } catch { /* Storage can be disabled. */ }
  };
  const isHidden = (item: Attention) => {
    const entry = hidden[item.key];
    return item.tone !== 'danger' && entry !== undefined && entry.until > Date.now() && toneRank[item.tone] <= toneRank[entry.tone];
  };
  return {
    shown: items.filter(item => !isHidden(item)),
    hidden: items.filter(isHidden),
    hide: (item: Attention) => save({ ...hidden, [item.key]: { until: Date.now() + HIDE_FOR_MS, tone: item.tone } }),
    unhide: (item: Attention) => { const next = { ...hidden }; delete next[item.key]; save(next); },
  };
}

function AttentionRow({ item, onHide, onUnhide }: { item: Attention; onHide?(): void; onUnhide?(): void }) {
  const Icon = toneIcon[item.tone];
  return <li className={`pd-attn-item ${item.tone}${onUnhide ? ' pd-attn-muted' : ''}`}>
    <Icon size={16} aria-label={item.tone === 'danger' ? 'Fix now' : item.tone === 'warning' ? 'Check' : 'For your information'} />
    <div><strong>{item.title}</strong><span>{item.detail}</span></div>
    <span className="pd-attn-actions">
      {onHide && <button type="button" className="pd-attn-hide" onClick={onHide} title="Hide this for a week. It comes back sooner if it gets worse." aria-label={`Hide “${item.title}” for a week`}><EyeOff size={13} /></button>}
      {onUnhide && <button type="button" className="pd-attn-hide" onClick={onUnhide} title="Show it again" aria-label={`Show “${item.title}” again`}><RotateCcw size={13} /></button>}
      <Link className="pd-link" to={item.to}>{item.action} <ChevronRight size={13} /></Link>
    </span>
  </li>;
}

export function Overview() {
  const attention = useAttention();
  const [kind, setKind] = useState<AttentionKind | 'all'>('all');
  const [showHidden, setShowHidden] = useState(false);
  const hiding = useHiddenAttention(attention.items);
  const { health, runway: balances, upstreams } = attention;
  const { statuses, runways, providers, balanceWorth, topUps, perDay } = useMemo(() => {
    const statuses = new Map(health?.providers.map(entry => [entry.upstreamId, entry]));
    const runways = new Map(balances?.map(entry => [entry.upstreamId, entry]));
    // Outages and depleted balances first. Break ties by health, then name.
    const rank = (id: string) => {
      const status = statuses.get(id)?.status ?? 'idle', left = runways.get(id)?.status;
      if (status === 'down' || left === 'empty' || left === 'critical') return 0;
      if (status === 'degraded' || left === 'low') return 1;
      return 2 + severity[status];
    };
    const providers = [...(upstreams ?? [])].sort((left, right) => rank(left.id) - rank(right.id) || left.name.localeCompare(right.name));
    let worth = 0, topUps = 0, perDay = 0;
    for (const entry of balances ?? []) {
      worth += entry.estimateUsd ?? entry.balanceUsd ?? 0;
      if (runwayNeedsTopUp(entry)) topUps++;
      perDay += entry.perDayUsd;
    }
    return { statuses, runways, providers, balanceWorth: balances ? worth : null, topUps, perDay };
  }, [health, balances, upstreams]);
  if (attention.loading) return <LoadingState shape="cards" />;
  if (attention.error) return <ErrorState error={attention.error} retry={attention.retry} />;
  const data = attention.margins!;
  const { total } = data;
  const items = hiding.shown;
  const counts = new Map<AttentionKind, number>();
  let urgent = 0;
  for (const item of items) {
    counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
    if (item.tone === 'danger') urgent++;
  }
  // Fall back to All when the last item in the selected category disappears.
  const activeKind = kind !== 'all' && counts.has(kind) ? kind : 'all';
  const shown = activeKind === 'all' ? items : items.filter(item => item.kind === activeKind);
  const problems = health ? health.totals.statuses.down + health.totals.statuses.degraded : 0;
  const balanceHelper = !balances ? 'Reading balances…'
    : [topUps ? `${topUps} need${topUps === 1 ? 's' : ''} a top-up soon` : balances.length ? 'No top-ups due' : 'No balances yet', perDay >= 0.01 ? `about ${balance(perDay)} spent a day` : ''].filter(Boolean).join(' · ');

  return <>
    <Guide />
    <div className="stats-grid">
      <StatCard label={`Profit · last ${data.days} days`} value={balance(total.profit)} helper={`${balance(total.revenue - total.unknownCostRevenue)} earned − ${balance(total.cost)} paid`} icon={<TrendingUp size={18} />} />
      <StatCard label={`Margin · last ${data.days} days`} value={total.marginPct === null ? '—' : percent(total.marginPct)} helper={total.unknownCostRequests ? `${total.unknownCostRequests.toLocaleString('en-US')} request${total.unknownCostRequests === 1 ? '' : 's'} excluded · cost unknown` : total.requests ? 'Every request priced' : 'No traffic'} icon={<Coins size={18} />} />
      <StatCard label="Success rate · 24 h" value={pct(health?.totals.successPct)} helper={health ? (problems ? `${health.totals.statuses.down} models down · ${health.totals.statuses.degraded} degraded` : health.totals.requests + health.totals.failed ? 'No degraded or down models' : 'No traffic') : 'Reading your Sub2API…'} icon={<Activity size={18} />} />
      <StatCard label="Provider balances" value={balanceWorth === null ? '…' : balance(balanceWorth)} helper={balanceHelper} icon={<Wallet size={18} />} />
    </div>

    <div className="pd-overview">
      <Card className="pd-attn">
        <div className="pd-card-head"><div><h2>Needs attention</h2>{urgent > 0 && <p className="pd-text-danger">{urgent} urgent</p>}</div></div>
        {items.length > 0 && <div className="pd-chips" role="group" aria-label="Show one kind">
          <button type="button" className={`pd-chip${activeKind === 'all' ? ' active' : ''}`} aria-pressed={activeKind === 'all'} onClick={() => setKind('all')}>All<b>{items.length}</b></button>
          {attentionKinds.map(entry => {
            const count = counts.get(entry.id) ?? 0;
            return <button key={entry.id} type="button" className={`pd-chip${activeKind === entry.id ? ' active' : ''}`} aria-pressed={activeKind === entry.id} disabled={!count} title={entry.about} onClick={() => setKind(entry.id)}>{entry.label}<b>{count}</b></button>;
          })}
        </div>}
        {items.length === 0 ? <p className="pd-muted pd-pad">{hiding.hidden.length ? 'No other open issues.' : 'No open issues.'}</p> : <ul className="pd-attn-list">{shown.map(item => <AttentionRow key={item.key} item={item} onHide={item.tone === 'danger' ? undefined : () => hiding.hide(item)} />)}</ul>}
        {hiding.hidden.length > 0 && <div className="pd-attn-hidden">
          <button type="button" className="pd-link" onClick={() => setShowHidden(open => !open)} aria-expanded={showHidden}>
            <EyeOff size={12} /> {hiding.hidden.length} hidden for a week · {showHidden ? 'hide them' : 'show them'}
          </button>
          {showHidden && <ul className="pd-attn-list">{hiding.hidden.map(item => <AttentionRow key={item.key} item={item} onUnhide={() => hiding.unhide(item)} />)}</ul>}
        </div>}
      </Card>

      <div className="pd-overview-side">
        <Card className="table-card">
          <div className="pd-card-head"><div><h2>Your groups</h2><p>Last {data.days} days on your Sub2API</p></div><Link className="pd-link" to="/admin/providers/margins">All groups <ArrowRight size={13} /></Link></div>
          <div className="data-table-wrap"><table className="data-table pd-mini-list">
            <thead><tr><th>Group</th><th className="align-right">Margin</th><th className="align-right">Profit</th></tr></thead>
            <tbody>{!data.groups.length && <tr><td colSpan={3} className="pd-muted">No groups in Sub2API.</td></tr>}{data.groups.map(group => <tr key={group.group.id}>
              <td><Link className="pd-row-link" to={`/admin/providers/margins#group-${group.group.id}`}><span className="pd-model">{group.group.name}</span><span className="pd-group-mult">{multiplier(group.group.multiplier)}</span></Link></td>
              <td className="align-right"><MarginBadge value={group.realised.marginPct} /></td>
              <td className={`align-right mono${group.realised.profit < 0 ? ' pd-text-danger' : ''}`}>{balance(group.realised.profit)}</td>
            </tr>)}</tbody>
          </table></div>
        </Card>

        <Card className="table-card">
          <div className="pd-card-head"><div><h2>Providers</h2><p>24-hour health · outages and low balances first</p></div><Link className="pd-link" to="/admin/providers/list">All providers <ArrowRight size={13} /></Link></div>
          <div className="data-table-wrap"><table className="data-table pd-mini-list">
            <thead><tr><th>Provider</th><th>Health</th><th className="align-right">Balance</th></tr></thead>
            <tbody>{!providers.length && <tr><td colSpan={3}><Link className="pd-link" to="/admin/providers/list">Connect your first provider <ArrowRight size={13} /></Link></td></tr>}{providers.slice(0, OVERVIEW_PROVIDERS).map(upstream => {
              const status = statuses.get(upstream.id);
              return <tr key={upstream.id}>
                <td><Link className="pd-row-link" to={`/admin/providers/${upstream.id}`}><UpstreamIcon upstream={upstream} size={18} /><span className="pd-model">{upstream.name}</span></Link></td>
                <td>{status ? <span className="pd-inline"><HealthBadge status={status.status} /><small className="pd-muted mono">{pct(status.successPct)}</small></span> : <span className="pd-muted">No traffic</span>}</td>
                <td className="align-right"><span className="mono">{balance(upstream.balanceRaw === null ? null : upstream.balanceRaw * upstream.funding.unitsPerRawUnit, upstream.funding.unit)}</span><RunwayNote runway={runways.get(upstream.id)} /></td>
              </tr>;
            })}
            {providers.length > OVERVIEW_PROVIDERS && <tr className="pd-mini-more"><td colSpan={3}><Link className="pd-link" to="/admin/providers/list?sort=attention">{providers.length - OVERVIEW_PROVIDERS} more <ArrowRight size={13} /></Link></td></tr>}</tbody>
          </table></div>
        </Card>
      </div>
    </div>
  </>;
}
