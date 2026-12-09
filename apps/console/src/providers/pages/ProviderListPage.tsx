import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, ScrollText, Search } from 'lucide-react';
import { platformLabels, platforms, type Platform, type ProviderVerdict, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Button, Card, EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { ConfirmDialog } from '../../components/Modal';
import { RowActionsMenu } from '../../components/RowActionsMenu';
import { PlatformBadge, SyncBadge } from '../components/ProviderUi';
import { Toolbar } from '../components/Layout';
import { UpstreamIcon } from '../components/UpstreamIcon';
import { HealthBadge, pct } from '../components/HealthTable';
import { RunwayNote, runwayNeedsTopUp } from '../components/Runway';
import type { Notify } from '../components/Toast';
import { SignInLine } from '../components/SignIn';
import { ProviderInUseDialog, inUseOf, providerInUse, type InUseItem } from '../components/ProviderInUse';

const noItems: InUseItem[] = [];
import { hostLabel } from '../lib/addresses';
import { browserSession, connectLabel, needsConnect } from '../lib/connect';
import { nextSyncText, useDashboardMode, useDeleteUpstream, useHealth, useRunway, useSyncUpstream, useUpstreams, useVerdicts } from '../lib/upstreams';
import { balance, fundingLabel, purchaseLabel } from '../lib/format';

function PriceCounts({ upstream }: { upstream: Upstream }) {
  const { fromApi, fromLogs, missing } = upstream.counts;
  return <>
    <div title="Groups on the panel">{upstream.counts.groups} group{upstream.counts.groups === 1 ? '' : 's'}</div>
    <span className="pd-counts">
      <span title="Prices listed by the panel">{fromApi} listed</span>
      {fromLogs > 0 && <span className="pd-counts-logs" title="Prices worked out from usage logs"><ScrollText size={11} /> {fromLogs}</span>}
      {missing > 0 && <span className="pd-counts-missing" title="Prices not known yet">{missing} missing</span>}
    </span>
  </>;
}

/** Whether it is worth using for what your groups sell, in a few words. The provider's own page says where. */
function VerdictCell({ verdict, loading }: { verdict?: ProviderVerdict; loading: boolean }) {
  if (!verdict) return <span className="pd-muted">{loading ? '…' : '—'}</span>;
  switch (verdict.verdict) {
    case 'worth_it': return <span title="Open it to see where, and to set it up"><b className="pd-text-success">{verdict.gainUsd >= 0.01 ? `+${balance(verdict.gainUsd)} a week` : 'Worth using'}</b><small className="pd-muted pd-block">{verdict.cheaperFor ? `cheaper for ${verdict.cheaperFor} models` : `prices ${verdict.fillsGaps} more`}</small></span>;
    case 'in_use': return <span title="It serves these models in your groups, and nothing else it sells beats what you use now">In use<small className="pd-muted pd-block">serves {verdict.servingFor} model{verdict.servingFor === 1 ? '' : 's'}</small></span>;
    case 'no_gain': return <span className="pd-muted" title="Nothing it sells would cost your groups less than now">Not cheaper</span>;
    case 'no_match': return <span className="pd-muted" title="None of your groups sell a model it offers">None of yours</span>;
    default: return <span className="pd-muted" title="Its prices are not known yet">Not known</span>;
  }
}

/** The Last sync cell's hover with background work on: "Next about 14:30", or why it is left out. No column of its own (the list is at its width limit). */
function nextSyncTitle(upstream: Upstream): string | undefined {
  const next = nextSyncText(upstream);
  return next && `${next.charAt(0).toUpperCase()}${next.slice(1)}`;
}

type Sort = 'added' | 'gain' | 'runway';

/** Every panel you buy from. A row opens the provider; the menu syncs, edits or deletes it. */
export function ProviderList({ onAdd, onEdit, onConnect, onNotice }: { onAdd(): void; onEdit(upstream: Upstream): void; onConnect(upstream: Upstream): void; onNotice: Notify }) {
  const { live } = useDashboardMode();
  const health = useHealth('24h');
  const runway = useRunway();
  const verdicts = useVerdicts();
  const [sort, setSort] = useState<Sort>('added');
  const upstreams = useUpstreams();
  const sync = useSyncUpstream();
  const remove = useDeleteUpstream();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<Upstream>();
  const [inUse, setInUse] = useState<{ upstream: Upstream; items: InUseItem[] }>();
  /** Deletes a provider; one that still has keys or accounts this dashboard made answers 409, which opens what is left (section 8). */
  const removeProvider = (upstream: Upstream) => remove.mutate(upstream.id, {
    onSuccess: () => { onNotice(`${upstream.name} deleted.`); setDeleting(undefined); setInUse(undefined); },
    onError: error => {
      setDeleting(undefined);
      if (providerInUse(error)) setInUse({ upstream, items: inUseOf(error) });
      else { setInUse(undefined); onNotice(error.message); }
    },
  });
  const [search, setSearch] = useState('');
  const [platform, setPlatform] = useState<Platform | 'all'>('all');
  const [problems, setProblems] = useState(false);
  const statusOf = (id: string) => health.data?.providers.find(entry => entry.upstreamId === id);
  const leftOf = (id: string) => runway.data?.find(entry => entry.upstreamId === id);
  const verdictOf = (id: string) => verdicts.data?.find(entry => entry.upstreamId === id);
  const hasProblem = (upstream: Upstream) => upstream.lastSync.status === 'error' || needsConnect(upstream) || upstream.counts.missing > 0 || ['down', 'degraded'].includes(statusOf(upstream.id)?.status ?? '') || runwayNeedsTopUp(leftOf(upstream.id));
  const list = useMemo(() => {
    const term = search.trim().toLowerCase();
    const shown = (upstreams.data ?? []).filter(upstream => (platform === 'all' || upstream.platform === platform)
      && (!term || `${upstream.name} ${upstream.baseUrl} ${upstream.routes.map(route => route.url).join(' ')}`.toLowerCase().includes(term))
      && (!problems || hasProblem(upstream)));
    // Balances that are spent come first, soonest to run out on top; ones nobody spends go last.
    const days = (upstream: Upstream) => { const left = leftOf(upstream.id); return !left ? Infinity : left.status === 'empty' ? -1 : left.daysLeft ?? Infinity; };
    if (sort === 'gain') shown.sort((left, right) => (verdictOf(right.id)?.gainUsd ?? 0) - (verdictOf(left.id)?.gainUsd ?? 0));
    if (sort === 'runway') shown.sort((left, right) => days(left) - days(right));
    return shown;
    // hasProblem and the sorts read health, days left and verdicts, which are in the dependency list.
  }, [upstreams.data, health.data, runway.data, verdicts.data, search, platform, problems, sort]); // eslint-disable-line react-hooks/exhaustive-deps

  if (upstreams.isLoading) return <LoadingState shape="table" />;
  if (upstreams.isError) return <ErrorState error={upstreams.error} retry={() => void upstreams.refetch()} />;
  const all = upstreams.data!;
  if (!all.length) return <EmptyState title="No providers yet" description="Add a Sub2API, New API or One API panel you buy from." action={<Button onClick={onAdd}><Plus size={15} /> Add provider</Button>} />;
  const runSync = (upstream: Upstream) => sync.mutate(upstream.id, {
    onSuccess: detail => onNotice(detail.upstream.lastSync.status === 'ok' ? `${upstream.name} synced.` : `${upstream.name}: ${detail.upstream.lastSync.message}`),
    onError: error => onNotice(error.message),
  });
  const withProblems = all.filter(hasProblem).length;

  return <Card className="table-card">
    <Toolbar end={<span className="pd-muted pd-toolbar-note">{list.length === all.length ? `${all.length} providers` : `${list.length} of ${all.length} providers`}</span>}>
      <label className="search-field pd-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search by name or address" aria-label="Search providers" /></label>
      <select className="compact-select" value={platform} onChange={event => setPlatform(event.target.value as Platform | 'all')} aria-label="Platform">
        <option value="all">All platforms</option>{platforms.map(id => <option key={id} value={id}>{platformLabels[id]}</option>)}
      </select>
      <select className="compact-select" value={sort} onChange={event => setSort(event.target.value as Sort)} aria-label="Order">
        <option value="added">In the order added</option><option value="gain">Most to gain first</option><option value="runway">Balance ending soonest first</option>
      </select>
      <label className="pd-check"><input type="checkbox" checked={problems} onChange={event => setProblems(event.target.checked)} /> Only with problems ({withProblems})</label>
    </Toolbar>
    {!list.length ? <EmptyState title="No providers match" description="Change the search or the filters." /> : <div className="data-table-wrap"><table className="data-table pd-providers-table">
      <thead><tr><th>Provider</th><th>Platform · sign-in</th><th>Groups · prices</th><th title="Real USD you paid for one unit of its balance">Cost of balance</th><th className="align-right">Balance</th><th title="Against what serves your models now, at your last 7 days of traffic">Worth using?</th><th>Health · 24 h</th><th>Last sync</th><th aria-label="Actions" /></tr></thead>
      <tbody>{list.map(upstream => {
        const status = statusOf(upstream.id);
        const session = browserSession(upstream);
        return <tr key={upstream.id} className="pd-clickable" onClick={() => navigate(`/admin/providers/${upstream.id}`)}>
          <td><div className="pd-provider-cell"><UpstreamIcon upstream={upstream} /><div><strong>{upstream.name}</strong><small className="pd-muted mono pd-block">{hostLabel(upstream.baseUrl)}</small>{upstream.routes.length > 1 && <small className="pd-route-count" title={upstream.routes.map(route => hostLabel(route.url)).join(', ')}>{upstream.routes.length} addresses{upstream.route.fastest ? ` · fastest ${hostLabel(upstream.route.fastest)}` : ''}</small>}</div></div></td>
          <td><PlatformBadge platform={upstream.platform} /><SignInLine upstream={upstream} /></td>
          <td><PriceCounts upstream={upstream} /></td>
          <td><span className="mono">{fundingLabel(upstream.funding, upstream.usdPerUnit)}</span><small className="pd-muted pd-block" title={upstream.funding.purchases.map(purchase => purchaseLabel(purchase, upstream.funding.unit)).join(', ')}>{purchaseLabel(upstream.funding.purchases.at(-1)!, upstream.funding.unit)}{upstream.funding.purchases.length > 1 ? ` +${upstream.funding.purchases.length - 1} more` : ''}</small></td>
          <td className="align-right"><span className="mono">{balance(upstream.balanceRaw === null ? null : upstream.balanceRaw * upstream.funding.unitsPerRawUnit, upstream.funding.unit)}</span><RunwayNote runway={leftOf(upstream.id)} loading={runway.isLoading} /></td>
          <td><VerdictCell verdict={verdictOf(upstream.id)} loading={verdicts.isLoading} /></td>
          <td>{status ? <><HealthBadge status={status.status} /><small className="pd-muted pd-block mono">{pct(status.successPct)} ok</small></> : <span className="pd-muted">{health.isLoading ? '…' : 'No traffic'}</span>}</td>
          <td title={nextSyncTitle(upstream)}><SyncBadge upstream={upstream} /></td>
          <td onClick={event => event.stopPropagation()}><div className="row-actions"><RowActionsMenu label={`Actions for ${upstream.name}`} items={[
            { label: 'Open', onSelect: () => navigate(`/admin/providers/${upstream.id}`) },
            { label: 'Sync now', onSelect: () => runSync(upstream), disabled: upstream.syncing },
            ...(session ? [{ label: live ? connectLabel(session) : `${connectLabel(session)} · live mode only`, onSelect: () => onConnect(upstream), disabled: !live }] : []),
            { label: 'Edit', onSelect: () => onEdit(upstream) },
            { label: 'Delete', danger: true, onSelect: () => setDeleting(upstream) },
          ]} /></div></td>
        </tr>;
      })}</tbody>
    </table></div>}
    <ConfirmDialog open={Boolean(deleting)} danger busy={remove.isPending} title={`Delete ${deleting?.name ?? ''}?`} description="Its stored sign-in, groups and prices are removed from the dashboard. Nothing changes on the panel itself." confirmLabel="Delete provider"
      onCancel={() => setDeleting(undefined)} onConfirm={() => deleting && removeProvider(deleting)} />
    <ProviderInUseDialog upstream={inUse?.upstream} items={inUse?.items ?? noItems} deleting={remove.isPending} onClose={() => setInUse(undefined)} onDelete={() => inUse && removeProvider(inUse.upstream)} />
  </Card>;
}
