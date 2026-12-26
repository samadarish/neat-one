import { useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { LayoutGrid, Plus, RefreshCw, ScrollText, Table2 } from 'lucide-react';
import { platformLabels, platforms, type HealthStatus, type Platform, type OverviewVerdict, type Runway, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Button, Card, EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { ConfirmDialog } from '../../components/Modal';
import { RowActionsMenu, type RowAction } from '../../components/RowActionsMenu';
import { PlatformBadge, SyncBadge } from '../components/ProviderUi';
import { OpenLink, SearchField, Toolbar } from '../components/Layout';
import { UpstreamIcon } from '../components/UpstreamIcon';
import { HealthBadge, pct } from '../components/HealthTable';
import { RunwayNote, runwayNeedsTopUp } from '../components/Runway';
import type { Notify } from '../components/Toast';
import { SignInLine } from '../components/SignIn';
import { ProviderInUseDialog, inUseOf, providerInUse, type InUseItem } from '../components/ProviderInUse';
import { hostLabel } from '../lib/addresses';
import { browserSession, connectLabel, needsConnect } from '../lib/connect';
import { useQueryState } from '../lib/query-state';
import { rememberList } from '../lib/list-memory';
import { nextSyncText, syncAllText, useDashboardMode, useDeleteUpstream, useOverviewHealth, useRunway, useSyncAll, useSyncUpstream, useUpstreams, useOverviewVerdicts } from '../lib/upstreams';
import { balance, fundingLabel, purchaseLabel } from '../lib/format';
import { ProgressLine } from '../components/SendProgress';

/**
 * Every panel you buy from, as cards (the default) or as a table, for when
 * the numbers are compared down a column. The search, the filters, the order
 * and the view are kept in the address, so coming back from a provider finds
 * the list as it was left (also through a provider page's back link, which
 * with its previous and next arrows follows the list as shown here). On a card
 * the arrow keys move to the next card and Enter opens it; “/” goes to the
 * search (ProvidersLayout).
 */

const noItems: InUseItem[] = [];

type Sort = 'added' | 'attention' | 'name' | 'gain' | 'runway';
const SORTS: readonly Sort[] = ['added', 'attention', 'name', 'gain', 'runway'];
type View = 'cards' | 'table';
const VIEWS: readonly View[] = ['cards', 'table'];

/** One fact about a provider in the list, read from what the page already has. */
type Facts = { status?: { status: HealthStatus; successPct: number | null }; left?: Runway; verdict?: OverviewVerdict };

/** The filters above the list: each says what it keeps, and the count is of what the search and platform leave. */
type Show = 'all' | 'signin' | 'balance' | 'health' | 'prices' | 'worth';
const SHOWS: ReadonlyArray<{ id: Exclude<Show, 'all'>; label: string; title: string; keeps(upstream: Upstream, facts: Facts): boolean }> = [
  { id: 'signin', label: 'Sign-in or sync failing', title: 'The panel ended the sign-in, or the last sync failed', keeps: upstream => needsConnect(upstream) || upstream.lastSync.status === 'error' },
  { id: 'balance', label: 'Balance running out', title: 'Spent, or ends within a few days at the rate your accounts spend it', keeps: (_, facts) => runwayNeedsTopUp(facts.left) },
  { id: 'health', label: 'Down or degraded', title: 'Over the last 24 hours of your own traffic', keeps: (_, facts) => facts.status?.status === 'down' || facts.status?.status === 'degraded' },
  { id: 'prices', label: 'Prices missing', title: 'Models it sells whose price is not known yet', keeps: upstream => upstream.counts.missing > 0 },
  { id: 'worth', label: 'Worth using', title: 'Would cost your groups less than what serves them now', keeps: (_, facts) => facts.verdict?.verdict === 'worth_it' },
];
const compareName = new Intl.Collator('en', { sensitivity: 'base' }).compare;
const SHOW_IDS: readonly Show[] = ['all', ...SHOWS.map(show => show.id)];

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
function VerdictCell({ verdict, loading }: { verdict?: OverviewVerdict; loading: boolean }) {
  if (!verdict) return <span className="pd-muted">{loading ? '…' : '—'}</span>;
  switch (verdict.verdict) {
    case 'worth_it': return <span title="Open it to see where, and to set it up"><b className="pd-text-success">{verdict.gainUsd >= 0.01 ? `+${balance(verdict.gainUsd)} a week` : 'Worth using'}</b><small className="pd-muted pd-block">{verdict.cheaperFor ? `cheaper for ${verdict.cheaperFor} models` : `prices ${verdict.fillsGaps} more`}</small></span>;
    case 'in_use': return <span title="It serves these models in your groups, and nothing else it sells beats what you use now">In use<small className="pd-muted pd-block">serves {verdict.servingFor} model{verdict.servingFor === 1 ? '' : 's'}</small></span>;
    case 'no_gain': return <span className="pd-muted" title="Nothing it sells would cost your groups less than now">Not cheaper</span>;
    case 'no_match': return <span className="pd-muted" title="None of your groups sell a model it offers">None of yours</span>;
    default: return <span className="pd-muted" title="Its prices are not known yet">Not known</span>;
  }
}

/** The Last sync hover with background work on: "Next about 14:30", or why it is left out. */
function nextSyncTitle(upstream: Upstream): string | undefined {
  const next = nextSyncText(upstream);
  return next && `${next.charAt(0).toUpperCase()}${next.slice(1)}`;
}

const balanceOf = (upstream: Upstream) => balance(upstream.balanceRaw === null ? null : upstream.balanceRaw * upstream.funding.unitsPerRawUnit, upstream.funding.unit);

function CostOfBalance({ upstream }: { upstream: Upstream }) {
  const { purchases, unit } = upstream.funding;
  return <><span className="mono">{fundingLabel(upstream.funding, upstream.usdPerUnit)}</span><small className="pd-muted pd-block" title={purchases.map(purchase => purchaseLabel(purchase, unit)).join(', ')}>{purchaseLabel(purchases.at(-1)!, unit)}{purchases.length > 1 ? ` +${purchases.length - 1} more` : ''}</small></>;
}

function HealthNow({ status, loading }: { status: Facts['status']; loading: boolean }) {
  return status ? <><HealthBadge status={status.status} />{status.successPct !== null && <small className="pd-muted pd-block mono">{pct(status.successPct)} ok</small>}</> : <span className="pd-muted">{loading ? '…' : 'No traffic'}</span>;
}

/** Red when it needs you now (sign-in ended, sync failed, down, out of balance), amber when soon; the card's top edge shows it. */
function toneOf(upstream: Upstream, facts: Facts): 'danger' | 'warning' | undefined {
  if (needsConnect(upstream) || upstream.lastSync.status === 'error' || facts.status?.status === 'down' || facts.left?.status === 'empty' || facts.left?.status === 'critical') return 'danger';
  if (facts.status?.status === 'degraded' || facts.left?.status === 'low') return 'warning';
  return undefined;
}

const ARROWS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
/** Arrow keys between the cards, by where they sit: up and down move a whole row. */
function moveBetweenCards(event: KeyboardEvent<HTMLElement>) {
  if (!ARROWS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
  const links = [...event.currentTarget.querySelectorAll<HTMLElement>('.pd-pcard-open')];
  const index = links.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  const cards = links.map(link => link.closest<HTMLElement>('.pd-pcard')!);
  const columns = Math.max(1, cards.filter(card => card.offsetTop === cards[0]!.offsetTop).length);
  const next = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - columns, ArrowDown: index + columns, Home: 0, End: links.length - 1 }[event.key]!;
  if (next < 0 || next >= links.length || next === index) return;
  event.preventDefault();
  links[next]!.focus();
}

/** A click anywhere on a card opens it, unless it was on a control, or selected text. Ctrl or ⌘ opens it in a new tab. */
function openFrom(event: MouseEvent<HTMLElement>, to: string, navigate: (to: string) => void) {
  if ((event.target as HTMLElement).closest('a, button, input, select, label, [role="menu"]')) return;
  if (window.getSelection()?.toString()) return;
  if (event.ctrlKey || event.metaKey) window.open(to, '_blank', 'noopener');
  else navigate(to);
}

function ProviderCard({ upstream, facts, loading, menu, onOpen }: { upstream: Upstream; facts: Facts; loading: { health: boolean; runway: boolean; verdicts: boolean }; menu: ReactNode; onOpen(event: MouseEvent<HTMLElement>): void }) {
  const tone = toneOf(upstream, facts);
  const routes = upstream.routes.length;
  return <article className={`pd-pcard${tone ? ` pd-pcard-${tone}` : ''}`} onClick={onOpen}>
    <header className="pd-pcard-head">
      <UpstreamIcon upstream={upstream} />
      <div className="pd-pcard-title">
        <Link className="pd-pcard-open" to={`/admin/providers/${upstream.id}`}>{upstream.name}</Link>
        <small className="pd-muted mono pd-clip" title={upstream.baseUrl}><OpenLink url={upstream.baseUrl}>{hostLabel(upstream.baseUrl)}</OpenLink>{routes > 1 && <span className="pd-pcard-routes" title={`${routes} addresses: ${upstream.routes.map(route => hostLabel(route.url)).join(', ')}${upstream.route.fastest ? `. Fastest ${hostLabel(upstream.route.fastest)}` : ''}`}> +{routes - 1} more</span>}</small>
      </div>
      <PlatformBadge platform={upstream.platform} />
      <div className="row-actions pd-pcard-menu" onClick={event => event.stopPropagation()}>{menu}</div>
    </header>
    <div className="pd-pcard-key">
      <div><span className="pd-pcard-label">Balance</span><strong className="mono">{balanceOf(upstream)}</strong><RunwayNote runway={facts.left} loading={loading.runway} /></div>
      <div><span className="pd-pcard-label" title="Against what serves your models now, at your last 7 days of traffic">Worth using?</span><VerdictCell verdict={facts.verdict} loading={loading.verdicts} /></div>
    </div>
    <dl className="pd-pcard-facts">
      <div><dt title="Real USD you paid for one unit of its balance">Cost</dt><dd><CostOfBalance upstream={upstream} /></dd></div>
      <div><dt>Prices</dt><dd><PriceCounts upstream={upstream} /></dd></div>
      <div><dt>Sign-in</dt><dd><SignInLine upstream={upstream} /></dd></div>
    </dl>
    <footer className="pd-pcard-foot">
      <div className="pd-pcard-health" title="Health over the last 24 hours of your traffic"><HealthNow status={facts.status} loading={loading.health} /></div>
      <div className="pd-pcard-sync" title={nextSyncTitle(upstream)}><SyncBadge upstream={upstream} /></div>
    </footer>
  </article>;
}

/** Every panel you buy from. A card (or row) opens the provider; its menu syncs, edits or deletes it. */
export function ProviderList({ onAdd, onEdit, onConnect, onNotice }: { onAdd(): void; onEdit(upstream: Upstream): void; onConnect(upstream: Upstream): void; onNotice: Notify }) {
  const { live } = useDashboardMode();
  const health = useOverviewHealth();
  const runway = useRunway();
  const verdicts = useOverviewVerdicts();
  const upstreams = useUpstreams();
  const sync = useSyncUpstream();
  const syncAll = useSyncAll();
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
      else { setInUse(undefined); onNotice(error.message, undefined, 'error'); }
    },
  });
  const [query, setQuery] = useQueryState<string>('q', '');
  // Typed here and copied to the address, so a keystroke never waits on the router.
  const [search, setSearch] = useState(query);
  useEffect(() => { setSearch(query); }, [query]);
  const [platform, setPlatform] = useQueryState<Platform | 'all'>('platform', 'all', ['all', ...platforms]);
  const [sort, setSort] = useQueryState<Sort>('sort', 'added', SORTS);
  const [show, setShow] = useQueryState<Show>('show', 'all', SHOW_IDS);
  const [view, setView] = useQueryState<View>('view', 'cards', VIEWS);
  const [, setParams] = useSearchParams();
  const location = useLocation();

  const factsOf = useMemo(() => {
    const statuses = new Map(health.data?.providers.map(item => [item.upstreamId, item]));
    const balances = new Map(runway.data?.map(item => [item.upstreamId, item]));
    const gains = new Map(verdicts.data?.map(item => [item.upstreamId, item]));
    const facts = new Map<string, Facts>();
    for (const { id } of upstreams.data ?? []) {
      facts.set(id, { status: statuses.get(id), left: balances.get(id), verdict: gains.get(id) });
    }
    return (id: string) => facts.get(id)!;
  }, [upstreams.data, health.data, runway.data, verdicts.data]);
  const searchable = useMemo(() => (upstreams.data ?? []).map(upstream => ({
    upstream, text: `${upstream.name} ${upstream.baseUrl} ${upstream.routes.map(route => route.url).join(' ')}`.toLowerCase(),
  })), [upstreams.data]);
  const { scoped, counted } = useMemo(() => {
    const term = search.trim().toLowerCase();
    const scoped: Upstream[] = [];
    const counted = SHOWS.map(entry => ({ ...entry, count: 0 }));
    for (const { upstream, text } of searchable) {
      if ((platform !== 'all' && upstream.platform !== platform) || (term && !text.includes(term))) continue;
      scoped.push(upstream);
      const facts = factsOf(upstream.id);
      for (const entry of counted) if (entry.keeps(upstream, facts)) entry.count++;
    }
    return { scoped, counted };
  }, [searchable, factsOf, search, platform]);
  const list = useMemo(() => {
    const filter = SHOWS.find(entry => entry.id === show);
    const shown = filter ? scoped.filter(upstream => filter.keeps(upstream, factsOf(upstream.id))) : [...scoped];
    // Balances that are spent come first, soonest to run out on top; ones nobody spends go last.
    const days = (upstream: Upstream) => { const left = factsOf(upstream.id).left; return !left ? Infinity : left.status === 'empty' ? -1 : left.daysLeft ?? Infinity; };
    if (sort === 'name') shown.sort((left, right) => compareName(left.name, right.name));
    // Red cards first, then amber, each by name (12 Dec 2026).
    const rank = (upstream: Upstream) => { const tone = toneOf(upstream, factsOf(upstream.id)); return tone === 'danger' ? 0 : tone === 'warning' ? 1 : 2; };
    if (sort === 'attention') shown.sort((left, right) => rank(left) - rank(right) || compareName(left.name, right.name));
    if (sort === 'gain') shown.sort((left, right) => (factsOf(right.id).verdict?.gainUsd ?? 0) - (factsOf(left.id).verdict?.gainUsd ?? 0));
    if (sort === 'runway') shown.sort((left, right) => days(left) - days(right));
    return shown;
  }, [scoped, factsOf, show, sort]);
  // The list as shown, for a provider page's back link and its previous and next arrows.
  useEffect(() => { if (upstreams.data) rememberList({ search: location.search, ids: list.map(upstream => upstream.id) }); }, [upstreams.data, list, location.search]);

  if (upstreams.isLoading) return <LoadingState shape={view === 'cards' ? 'cards' : 'table'} />;
  if (upstreams.isError) return <ErrorState error={upstreams.error} retry={() => void upstreams.refetch()} />;
  const all = upstreams.data!;
  if (!all.length) return <EmptyState title="No providers yet" description="Add a Sub2API, New API or One API panel you buy from." action={<Button onClick={onAdd}><Plus size={15} /> Add provider</Button>} />;
  const runSync = (upstream: Upstream) => sync.mutate(upstream.id, {
    onSuccess: detail => detail.upstream.lastSync.status === 'ok'
      ? onNotice(`${upstream.name} synced.`)
      : onNotice(`${upstream.name}: ${detail.upstream.lastSync.message}`, undefined, 'error'),
    onError: error => onNotice(error.message, undefined, 'error'),
  });
  // Sync all (the owner's ask, 12 Dec 2026): off while any provider is syncing, which the button counts.
  const syncingCount = all.filter(upstream => upstream.syncing).length;
  // The last Sync all's providers (started, and those syncing already): how many of them are done, for its bar.
  const syncAllTotal = syncAll.data ? syncAll.data.started + syncAll.data.already : 0;
  const runSyncAll = () => syncAll.mutate(undefined, { onSuccess: result => onNotice(syncAllText(result), undefined, result.skipped.length ? 'warning' : 'info'), onError: error => onNotice(error.message, undefined, 'error') });
  const menuFor = (upstream: Upstream) => {
    const session = browserSession(upstream);
    const items: RowAction[] = [
      { label: 'Open', onSelect: () => navigate(`/admin/providers/${upstream.id}`) },
      { label: 'Sync now', onSelect: () => runSync(upstream), disabled: upstream.syncing },
      ...(session ? [{ label: live ? connectLabel(session) : `${connectLabel(session)} · live mode only`, onSelect: () => onConnect(upstream), disabled: !live }] : []),
      { label: 'Edit', onSelect: () => onEdit(upstream) },
      { label: 'Delete', danger: true, onSelect: () => setDeleting(upstream) },
    ];
    return <RowActionsMenu label={`Actions for ${upstream.name}`} items={items} />;
  };
  const loading = { health: health.isLoading, runway: runway.isLoading, verdicts: verdicts.isLoading };
  const open = (upstream: Upstream) => (event: MouseEvent<HTMLElement>) => openFrom(event, `/admin/providers/${upstream.id}`, navigate);
  // One change to the address: each setter alone would start from the address as this render read it, and the last would undo the others.
  const clear = () => {
    setSearch('');
    setParams(current => { const next = new URLSearchParams(current); for (const key of ['q', 'platform', 'show']) next.delete(key); return next; }, { replace: true });
  };

  return <div className="pd-plist">
    <Card className="pd-plist-bar">
      <Toolbar end={<>
        <span className="pd-muted pd-toolbar-note" aria-live="polite">{list.length === all.length ? `${all.length} providers` : `${list.length} of ${all.length} providers`}</span>
        <div className="pd-segmented" role="group" aria-label="View">
          <button type="button" className={view === 'cards' ? 'active' : ''} aria-pressed={view === 'cards'} onClick={() => setView('cards')} title="Cards"><LayoutGrid size={13} /> Cards</button>
          <button type="button" className={view === 'table' ? 'active' : ''} aria-pressed={view === 'table'} onClick={() => setView('table')} title="Table: compare the numbers down a column"><Table2 size={13} /> Table</button>
        </div>
        <Button variant="secondary" className="pd-button-sm" onClick={runSyncAll} disabled={syncAll.isPending || syncingCount > 0}
          title={syncingCount ? 'Each provider shows when its sync ends.' : 'Reads every provider’s panel now, two at a time. Providers whose sign-in was refused or that need Connect are left out.'}>
          <RefreshCw size={13} className={syncAll.isPending || syncingCount ? 'spin' : undefined} /> {syncingCount ? `Syncing ${syncingCount}…` : 'Sync all'}
        </Button>
      </>}>
        <SearchField label="Search providers" placeholder="Search by name or address" value={search} onChange={value => { setSearch(value); setQuery(value); }} />
        <select className="compact-select" value={platform} onChange={event => setPlatform(event.target.value as Platform | 'all')} aria-label="Platform">
          <option value="all">All platforms</option>{platforms.map(id => <option key={id} value={id}>{platformLabels[id]}</option>)}
        </select>
        <select className="compact-select" value={sort} onChange={event => setSort(event.target.value as Sort)} aria-label="Order">
          <option value="added">Date added</option><option value="attention">Needs attention</option><option value="name">Name A–Z</option><option value="gain">Highest potential savings</option><option value="runway">Lowest runway</option>
        </select>
      </Toolbar>
      {syncAllTotal > 0 && syncingCount > 0 && <ProgressLine label={`Sync all: ${Math.max(0, syncAllTotal - syncingCount)} of ${syncAllTotal} synced, two at a time`} done={Math.max(0, syncAllTotal - syncingCount)} total={syncAllTotal} />}
      <div className="pd-chips pd-plist-chips" role="group" aria-label="Show">
        <button type="button" className={`pd-chip${show === 'all' ? ' active' : ''}`} aria-pressed={show === 'all'} onClick={() => setShow('all')}>All <b>{scoped.length}</b></button>
        {counted.map(entry => <button key={entry.id} type="button" className={`pd-chip pd-plist-chip-${entry.id}${show === entry.id ? ' active' : ''}`} aria-pressed={show === entry.id} title={entry.title}
          disabled={!entry.count && show !== entry.id} onClick={() => setShow(show === entry.id ? 'all' : entry.id)}>{entry.label} <b>{entry.count}</b></button>)}
      </div>
    </Card>
    {!list.length ? <Card><EmptyState title="No providers match" description="No provider matches your search and filters." action={<Button variant="secondary" onClick={clear}>Show all providers</Button>} /></Card>
      : view === 'cards' ? <div className="pd-pcards" onKeyDown={moveBetweenCards}>
        {list.map(upstream => <ProviderCard key={upstream.id} upstream={upstream} facts={factsOf(upstream.id)} loading={loading} menu={menuFor(upstream)} onOpen={open(upstream)} />)}
      </div>
      : <Card className="table-card"><div className="data-table-wrap"><table className="data-table pd-providers-table">
        <thead><tr><th>Provider</th><th>Platform · sign-in</th><th>Groups · prices</th><th title="Real USD you paid for one unit of its balance">Cost of balance</th><th className="align-right">Balance</th><th title="Against what serves your models now, at your last 7 days of traffic">Worth using?</th><th>Health · 24 h</th><th>Last sync</th><th aria-label="Actions" /></tr></thead>
        <tbody>{list.map(upstream => {
          const facts = factsOf(upstream.id);
          return <tr key={upstream.id} className="pd-clickable" onClick={open(upstream)}>
            <td><div className="pd-provider-cell"><UpstreamIcon upstream={upstream} /><div><strong>{upstream.name}</strong><small className="pd-muted mono pd-block"><OpenLink url={upstream.baseUrl}>{hostLabel(upstream.baseUrl)}</OpenLink></small>{upstream.routes.length > 1 && <small className="pd-route-count" title={upstream.routes.map(route => hostLabel(route.url)).join(', ')}>{upstream.routes.length} addresses{upstream.route.fastest ? ` · fastest ${hostLabel(upstream.route.fastest)}` : ''}</small>}</div></div></td>
            <td><PlatformBadge platform={upstream.platform} /><SignInLine upstream={upstream} /></td>
            <td><PriceCounts upstream={upstream} /></td>
            <td><CostOfBalance upstream={upstream} /></td>
            <td className="align-right"><span className="mono">{balanceOf(upstream)}</span><RunwayNote runway={facts.left} loading={loading.runway} /></td>
            <td><VerdictCell verdict={facts.verdict} loading={loading.verdicts} /></td>
            <td><HealthNow status={facts.status} loading={loading.health} /></td>
            <td title={nextSyncTitle(upstream)}><SyncBadge upstream={upstream} /></td>
            <td onClick={event => event.stopPropagation()}><div className="row-actions">{menuFor(upstream)}</div></td>
          </tr>;
        })}</tbody>
      </table></div></Card>}
    <ConfirmDialog open={Boolean(deleting)} danger busy={remove.isPending} title={`Delete ${deleting?.name ?? ''}?`} description="Its stored sign-in, groups and prices are removed from the dashboard. Nothing changes on the panel itself." confirmLabel="Delete provider"
      onCancel={() => setDeleting(undefined)} onConfirm={() => deleting && removeProvider(deleting)} />
    <ProviderInUseDialog upstream={inUse?.upstream} items={inUse?.items ?? noItems} deleting={remove.isPending} onClose={() => setInUse(undefined)} onDelete={() => inUse && removeProvider(inUse.upstream)} />
  </div>;
}
