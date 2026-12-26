import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, ChevronLeft, ChevronRight, ChevronsDownUp, ChevronsUpDown, FlaskConical, Pencil, PlugZap, RefreshCw, Route, ScanSearch, Timer } from 'lucide-react';
import { CHARGED_MISMATCH_PCT, PRICE_MOVE_PCT, platformLabels, type Currency, type GroupModelPrice, type MarginGroup, type MarginRow, type ModelTest, type PriceComponents, type Upstream, type UpstreamDetail } from '@kineticrouter/portal-contract/upstreams';
import { blended, modelKey, realCost } from '@kineticrouter/upstream-client';
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { LISTED_ONLY, NO_REQUESTS_YET, PlatformBadge, Segmented, SourceBadge, StateTabs, SyncBadge } from '../components/ProviderUi';
import { PaidLine, PaidModal } from '../components/PaidPrices';
import { CopyButton, Fact, FactStrip, OpenLink, SourceLine, SearchField, Toolbar } from '../components/Layout';
import { ProviderForm } from '../components/ProviderForm';
import { DerivationModal } from '../components/DerivationModal';
import { UpstreamIcon } from '../components/UpstreamIcon';
import { RoutesTab } from '../components/RoutesTab';
import { HealthBadge, pct } from '../components/HealthTable';
import { ProviderHealthTab } from './HealthPage';
import { ErrorsSection } from './ErrorsPage';
import { PriceCompareModal } from '../components/PriceCompareModal';
import { ModelRoutingModal } from '../components/ModelRoutingModal';
import { ProbeModal } from '../components/ProbeModal';
import { QuickTestModal, cacheLabel, msText, speedText, testedTitle } from '../components/QuickTestModal';
import { ChangesTable } from '../components/ChangesTable';
import { VerdictCard } from '../components/VerdictCard';
import { SetupModal, type SetupPreset } from '../components/SetupModal';
import { RunwayNote, runwayDetail } from '../components/Runway';
import { Toast, useNotice, type Notify } from '../components/Toast';
import { SignInFact } from '../components/SignIn';
import { ConnectModal } from '../components/ConnectModal';
import { CONNECT_LIVE_ONLY, browserSession, connectLabel, needsConnect } from '../lib/connect';
import { nextSyncText, useChangeOff, useChanges, useDashboardMode, useHealth, useLogs, useMargins, useRunway, useSyncUpstream, useUpstream, useUpstreamsMeta } from '../lib/upstreams';
import { useQueryState } from '../lib/query-state';
import { listMemory, placeInList } from '../lib/list-memory';
import { useDashboardTitle } from '../lib/page-name';
import { channelName, keyName, moveLabel, movePct, moveTitle, shower, shownMove, unpaid } from '../lib/paid';
import { amount, balance, count, dateTime, fundingLabel, marginTone, multiplier, percent, purchaseLabel, relative, symbol, usd, type PriceView } from '../lib/format';
import './providers.css';

type Tab = 'groups' | 'health' | 'errors' | 'changes' | 'routes' | 'logs';
const tabs: Tab[] = ['groups', 'health', 'errors', 'changes', 'routes', 'logs'];

/**
 * One provider. The header says who it is, the strip under it holds the facts
 * you set or watch (balance, top-ups, health, sign-in, sync), the verdict says
 * whether it is worth using, and the tabs are the same lenses as the main
 * page, for this provider only.
 */
export function ProviderDetailPage() {
  const { id = '' } = useParams();
  const detail = useUpstream(id);
  const sync = useSyncUpstream();
  const health = useHealth('24h');
  const [params, setParams] = useSearchParams();
  // The tab is in the address, so a link can open one and Back returns to it. Old names still work.
  const [tabParam, setTab] = useQueryState<string>('tab', 'groups');
  const tab: Tab = tabParam === 'prices' ? 'groups' : tabParam === 'endpoints' ? 'logs' : tabs.find(item => item === tabParam) ?? 'groups';
  const [editing, setEditing] = useState(false);
  const { notice, notify: setNotice, clear } = useNotice();
  const [testing, setTesting] = useState(false);
  const [findingModels, setFindingModels] = useState(false);
  const [setup, setSetup] = useState<SetupPreset>();
  const runway = useRunway();
  const justAdded = params.get('new') === '1';
  const changes = useChanges(id);
  const { live } = useDashboardMode();
  // Price tests spend this provider's balance: off where changes, price tests or its panel type are off.
  const testOff = useChangeOff('price_test', [detail.data?.upstream.platform]);
  const meta = useUpstreamsMeta();
  const [connecting, setConnecting] = useState(false);
  useDashboardTitle(detail.data?.upstream.name);

  // ?connect=1 (right after adding a provider that signs in through the browser, or from Needs attention) opens Connect once.
  const connectAsked = params.get('connect') === '1';
  const askedFor = detail.data?.upstream;
  useEffect(() => {
    if (!connectAsked || !askedFor || !meta.data) return;
    if (live && browserSession(askedFor)) setConnecting(true);
    setParams(current => { const next = new URLSearchParams(current); next.delete('connect'); return next; }, { replace: true });
  }, [connectAsked, askedFor, meta.data, live, setParams]);

  if (detail.isLoading) return <LoadingState shape="panels" />;
  if (detail.isError) return <div className="pd-page"><div className="pd-detail-nav"><BackLink /></div><ErrorState error={detail.error} retry={() => void detail.refetch()} /></div>;
  const data = detail.data!;
  const { upstream } = data;
  const failed = upstream.lastSync.status === 'error';
  const session = browserSession(upstream);
  const status = health.data?.providers.find(item => item.upstreamId === upstream.id);
  const left = runway.data?.find(item => item.upstreamId === upstream.id);
  const runSync = () => sync.mutate(upstream.id, {
    onSuccess: result => result.upstream.lastSync.status === 'ok'
      ? setNotice('Synced. Groups and prices are up to date.')
      : setNotice(result.upstream.lastSync.message ?? 'The sync failed.', undefined, 'error'),
    onError: error => setNotice(error.message, undefined, 'error'),
  });
  const edit = (label: string) => <button className="pd-fact-edit" onClick={() => setEditing(true)}><Pencil size={12} /> {label}</button>;

  return <div className="pd-page">
    <div className="pd-detail-nav"><BackLink /><ProviderStepper id={upstream.id} tab={tab} /></div>
    <header className="page-header pd-detail-header">
      <div>
        <div className="pd-title-row"><UpstreamIcon upstream={upstream} size={34} /><h1>{upstream.name}</h1><PlatformBadge platform={upstream.platform} />{data.platformVersion && <span className="pd-muted mono">{data.platformVersion}</span>}</div>
        <p className="mono"><OpenLink url={upstream.baseUrl} />{upstream.website && upstream.website !== upstream.baseUrl && <span className="pd-muted"> · site <OpenLink url={upstream.website}>{upstream.website.replace(/^https:\/\//, '')}</OpenLink></span>}</p>
        {upstream.notes && <p>{upstream.notes}</p>}
      </div>
      <div className="page-header-actions pd-actions">
        <Button variant="secondary" onClick={() => setEditing(true)} title="Name, sign-in, website, API addresses and top-ups"><Pencil size={15} /> Edit</Button>
        <Button variant="secondary" onClick={() => setFindingModels(true)} disabled={failed || !upstream.lastSync.dataFrom || Boolean(testOff) || upstream.platform !== 'sub2api'}
          title={upstream.platform !== 'sub2api' ? 'Only Sub2API panels can be asked which models a group serves.' : testOff ?? (failed ? 'Fix the sign-in first' : 'Ask the panel which models the groups its price list leaves empty serve. Free.')}><ScanSearch size={15} /> Model discovery</Button>
        <Button variant="secondary" onClick={() => setTesting(true)} disabled={failed || !upstream.lastSync.dataFrom || Boolean(testOff)} title={testOff ?? (failed ? 'Fix the sign-in first' : 'Send a few tiny paid requests to learn prices straight away')}><FlaskConical size={15} /> Test prices</Button>
        <Button onClick={runSync} disabled={sync.isPending || upstream.syncing}><RefreshCw className={sync.isPending || upstream.syncing ? 'spin' : ''} size={15} /> {sync.isPending || upstream.syncing ? 'Syncing…' : 'Sync now'}</Button>
      </div>
    </header>

    {!failed && upstream.counts.missing > 0 && !upstream.syncing && upstream.lastSync.status === 'ok' && <div className={`pd-banner ${justAdded ? 'pd-banner-brand' : 'pd-banner-warning'}`} role="status">
      <FlaskConical size={17} />
      <div><strong>{justAdded ? `${upstream.name} is synced. ` : ''}{upstream.counts.missing} price{upstream.counts.missing === 1 ? ' is' : 's are'} still missing</strong>
        <span>The panel and usage logs don’t show enough pricing data. Review the estimated cost before sending paid test requests.{testOff && ` ${testOff}`}</span></div>
      <Button onClick={() => setTesting(true)} disabled={Boolean(testOff)} title={testOff}>Test now</Button>
    </div>}

    {failed && <div className="pd-banner pd-banner-danger" role="alert">
      <AlertTriangle size={17} />
      <div><strong>The last sync failed {relative(upstream.lastSync.at)}: {upstream.lastSync.message}</strong>
        <span>{upstream.lastSync.dataFrom ? `Groups and prices below are from the last successful sync, ${relative(upstream.lastSync.dataFrom)} (${dateTime(upstream.lastSync.dataFrom)}).` : 'No data has been read from this panel yet.'}</span></div>
      {session
        ? <Button variant="secondary" onClick={() => setConnecting(true)} disabled={!live} title={live ? undefined : CONNECT_LIVE_ONLY}><PlugZap size={14} /> {connectLabel(session)}</Button>
        : <Button variant="secondary" onClick={() => setEditing(true)}>Update sign-in</Button>}
    </div>}

    <FactStrip>
      <Fact label="Balance" value={<span className="pd-inline"><span className="mono">{balance(upstream.balanceRaw === null ? null : upstream.balanceRaw * upstream.funding.unitsPerRawUnit, upstream.funding.unit)}</span><RunwayNote runway={left} loading={runway.isLoading} /></span>}
        title={runwayDetail(left)}
        helper={left?.failingSince
          ? `Read ${relative(left.balanceAt)}, so it is out of date: your requests there fail for lack of balance since ${relative(left.failingSince)}`
          : `Worth ${balance(upstream.balanceRaw === null ? null : upstream.balanceRaw * upstream.usdPerRawUnit)} at your top-up cost${left && left.perDayUsd >= 0.005 ? `. Your accounts spend about ${balance(left.perDayUsd)} a day` : ''}`} />
      <Fact label="Real cost of balance" action={edit('Top-ups')} value={<span className="mono">{fundingLabel(upstream.funding, upstream.usdPerUnit)}</span>}
        title={upstream.funding.purchases.map(purchase => purchaseLabel(purchase, upstream.funding.unit)).join(', ')}
        helper={`${upstream.funding.purchases.length} top-up${upstream.funding.purchases.length === 1 ? '' : 's'}${upstream.funding.purchases.length > 1 ? `, ${upstream.funding.basis === 'latest' ? 'latest only' : 'averaged'}` : ''}: ${purchaseLabel(upstream.funding.purchases.at(-1)!, upstream.funding.unit)}`} />
      <Fact label="Health · 24 h" action={<button className="pd-fact-edit" onClick={() => setTab('health')}>Details <ChevronRight size={12} /></button>} value={status ? <HealthBadge status={status.status} /> : health.data ? <HealthBadge status="idle" /> : <span className="pd-muted">…</span>}
        helper={status ? `${pct(status.successPct)} of ${(status.requests + status.failed).toLocaleString('en-US')} requests worked` : health.data ? 'None of your accounts use it yet' : health.isError ? 'Your Sub2API could not be read' : 'Reading your Sub2API…'} />
      <SignInFact upstream={upstream} onEdit={() => setEditing(true)} onConnect={() => setConnecting(true)} />
      <Fact label="Last sync" value={<SyncBadge upstream={upstream} />} helper={lastSyncHelper(upstream)} />
    </FactStrip>

    <VerdictCard upstream={upstream} expanded={justAdded} onSetup={setSetup} />

    <StateTabs label="Provider sections" value={tab} onChange={setTab} items={[
      { id: 'groups', label: 'Groups & prices', count: data.prices.length },
      { id: 'health', label: 'Health' },
      { id: 'errors', label: 'Errors' },
      { id: 'changes', label: 'Price changes', count: changes.data?.length },
      { id: 'routes', label: 'API addresses', count: upstream.routes.length },
      { id: 'logs', label: 'Sync & logs' },
    ]} />
    {tab === 'groups' && <PricesSection data={data} initialLayout={tabParam === 'prices' ? 'models' : 'groups'} onNotice={setNotice} onSetup={group => setSetup({ upstreamId: upstream.id, upstreamName: upstream.name, group })} />}
    {tab === 'health' && <ProviderHealthTab upstreamId={upstream.id} />}
    {tab === 'errors' && <ErrorsSection upstreamId={upstream.id} />}
    {tab === 'routes' && <RoutesTab upstream={upstream} onNotice={setNotice} onEdit={() => setEditing(true)} />}
    {tab === 'logs' && <SyncTab data={data} />}
    {tab === 'changes' && (changes.isLoading ? <LoadingState shape="table" /> : changes.isError ? <ErrorState error={changes.error} retry={() => void changes.refetch()} /> : <>
      <Card className="table-card"><ChangesTable changes={changes.data!} showProvider={false} /></Card>
      <SourceLine>Syncs track listed prices. Billing logs also reveal unlisted changes.{changes.data!.some(change => change.average) ? ` Marketplace changes require a ${PRICE_MOVE_PCT}% move in the 4-hour average.` : ''}</SourceLine>
    </>)}
    <ProbeModal upstream={upstream} open={testing} onClose={() => setTesting(false)} onDone={setNotice} onNotice={setNotice} />
    <ProbeModal mode="find" upstream={upstream} open={findingModels} onClose={() => setFindingModels(false)} onDone={setNotice} onNotice={setNotice} />

    <ProviderForm open={editing} upstream={upstream} onClose={() => setEditing(false)} onSaved={saved => {
      setEditing(false);
      // A browser sign-in that is still to be made (new, or dropped because the address changed): offer Connect straight away.
      if (live && needsConnect(saved)) { setNotice('Saved. Connect the sign-in next.'); setConnecting(true); }
      else if (failed) setNotice('Saved. Sync now to try the new sign-in.', undefined, 'warning');
      else setNotice('Saved.');
    }} />
    <ConnectModal upstream={connecting ? upstream : undefined} onClose={() => setConnecting(false)} onConnected={(_, account) => setNotice(`Connected${account ? ` as ${account}` : ''}. Its groups and prices are being read now.`)} />
    <SetupModal preset={setup} onClose={() => setSetup(undefined)} onNotice={setNotice} />
    <Toast notice={notice} notify={setNotice} onClose={clear} />
  </div>;
}

/**
 * Under Last sync: how long it took (or when it ran), and with background
 * work on when the next one comes, or why the server leaves it out.
 */
function lastSyncHelper(upstream: Upstream): string {
  const took = upstream.lastSync.durationMs && upstream.lastSync.durationMs >= 100 ? `Took ${(upstream.lastSync.durationMs / 1000).toFixed(1)} s` : upstream.lastSync.at ? dateTime(upstream.lastSync.at) : '—';
  const next = nextSyncText(upstream);
  if (next === undefined) return took;
  return upstream.nextSyncAt === null ? next : `${took} · ${next}`;
}

/** Back to the Providers list as it was left: its search, filters, order and view (12 Dec 2026). */
function BackLink() {
  return <Link to={`/admin/providers/list${listMemory()?.search ?? ''}`} className="pd-back"><ArrowLeft size={14} /> Providers</Link>;
}

/**
 * The previous and next provider of the list as it was last shown, on the
 * same tab, so providers can be gone through one after another (12 Dec 2026).
 * [ and ] step too, except while typing or with a dialog open. Shown only for
 * a provider that is in that list.
 */
function ProviderStepper({ id, tab }: { id: string; tab: Tab }) {
  const navigate = useNavigate();
  const place = placeInList(id);
  const hrefOf = (other: string | undefined) => other && `/admin/providers/${other}${tab === 'groups' ? '' : `?tab=${tab}`}`;
  const previous = hrefOf(place?.previous), next = hrefOf(place?.next);
  useEffect(() => {
    const step = (event: KeyboardEvent) => {
      if ((event.key !== '[' && event.key !== ']') || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('.modal-layer')) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      const to = event.key === '[' ? previous : next;
      if (!to) return;
      event.preventDefault();
      void navigate(to);
    };
    document.addEventListener('keydown', step);
    return () => document.removeEventListener('keydown', step);
  }, [previous, next, navigate]);
  if (!place || place.total < 2) return null;
  const arrow = (to: string | undefined, label: string, key: string, icon: ReactNode) => to
    ? <Link to={to} className="pd-stepper-arrow" aria-label={label} title={`${label} (${key})`}>{icon}</Link>
    : <span className="pd-stepper-arrow" aria-disabled="true">{icon}</span>;
  return <nav className="pd-stepper" aria-label="Previous and next provider">
    {arrow(previous, 'Previous provider', '[', <ChevronLeft size={15} />)}
    <span className="pd-muted" title="In the Providers list as you last left it">{place.index + 1} of {place.total}</span>
    {arrow(next, 'Next provider', ']', <ChevronRight size={15} />)}
  </nav>;
}

/**
 * Prices in USD, or (listed) in the panel's own unit: raw units × shown units per raw unit, in one
 * small cell: input and output on the first line, the cache's read and write under them.
 * `listed` is given when the prices are what the logs charge instead: each part then says the listed price on hover.
 */
function PriceCell({ prices, listed, empty, currency = 'USD', scale = 1 }: { prices: PriceComponents | null; listed?: PriceComponents | null; empty?: string; currency?: Currency; scale?: number }) {
  const show = (value: number | undefined) => amount(value === undefined ? undefined : value * scale, currency);
  const title = (component: keyof PriceComponents, name: string) => listed ? (listed[component] === undefined ? `${name}: not on the price list` : `${name} listed at ${show(listed[component])}`) : !prices ? empty : undefined;
  // No cost known (a charged price whose input or output the logs cannot show yet): the list stays on hover.
  if (!prices) return <td className="pd-price-cell pd-muted" title={empty ?? title('input', 'Input')}>—</td>;
  if (prices.perRequest !== undefined) return <td className="pd-price-cell" title={title('perRequest', 'Per call')}><span className="mono">{show(prices.perRequest)}</span> <span className="pd-muted">per call</span></td>;
  const cached = prices.cacheRead !== undefined || prices.cacheWrite !== undefined;
  return <td className="pd-price-cell">
    <span className="pd-price-line"><span title={title('input', 'Input')}><span className="pd-muted">in</span> <span className="mono">{show(prices.input)}</span></span><span title={title('output', 'Output')}><span className="pd-muted">out</span> <span className="mono">{show(prices.output)}</span></span></span>
    <span className="pd-price-line pd-price-cache">{cached
      ? <><span title={title('cacheRead', 'Cache read')}><span className="pd-muted">cache r</span> <span className="mono">{show(prices.cacheRead)}</span></span><span title={title('cacheWrite', 'Cache write')}><span className="pd-muted">w</span> <span className="mono">{show(prices.cacheWrite)}</span></span></>
      : <span className="pd-muted" title="No cache price known yet. A price test with “Also find cache prices” can find it where the panel’s logs show each part’s cost.">no cache price</span>}</span>
  </td>;
}

/**
 * A model's newest quick test in four cells: latency, time to the first
 * token, the cache, and the speed. Untested: dashes, with how to test it.
 */
function TestCells({ test }: { test: ModelTest | undefined }) {
  if (!test) return <>{['latency', 'ttft', 'cache', 'speed'].map(key => <td key={key} className="align-right pd-muted pd-test-cell" title="Not tested yet: press Test at the right of the row.">—</td>)}</>;
  const title = testedTitle(test);
  if (!test.answered) return <><td className="align-right pd-test-cell" title={title}><Badge tone="danger">Failed</Badge></td><td className="align-right pd-muted pd-test-cell" title={title}>—</td><td className="align-right pd-muted pd-test-cell" title={title}>—</td><td className="align-right pd-muted pd-test-cell" title={title}>—</td></>;
  const cache = cacheLabel(test.cache);
  return <>
    <td className="align-right mono pd-test-cell" title={title}>{msText(test.latencyMs)}</td>
    <td className="align-right mono pd-test-cell" title={title}>{msText(test.ttftMs)}</td>
    <td className="align-right pd-test-cell" title={`${cache.title} ${title}`}><Badge tone={cache.tone}>{cache.text}</Badge></td>
    <td className="align-right mono pd-test-cell" title={title}>{speedText(test.tokensPerSec)}</td>
  </>;
}

type Layout = 'groups' | 'models';
type Show = 'all' | 'missing' | 'unconfirmed' | 'changed' | 'uncatalogued';

/** Real cost per 1M at a 3:1 input:output mix (or per call), to rank one model's groups. */
const rankCost = (price: GroupModelPrice) => price.real ? price.real.perRequest ?? blended(price.real, { input: 3, output: 1 }) : null;
/** A price still to be found: missing, and not one the panel said it does not serve. */
const isMissing = (price: GroupModelPrice) => price.source === 'missing' && !price.notServed;

/**
 * Groups and their prices in one place. By group: each group opens to its
 * models. By model: every group a model is in, side by side, cheapest marked.
 * “In your groups” answers whether a price is any good for you: the margin
 * each of your groups would make on it, and whether it serves that group now.
 */
function PricesSection({ data, initialLayout, onNotice, onSetup }: { data: UpstreamDetail; initialLayout: Layout; onNotice: Notify; onSetup(group: string): void }) {
  const changes = useChanges(data.upstream.id);
  const margins = useMargins();
  // Kept in the address, so another tab and back, or a link, finds them as they were left.
  const [layout, setLayout] = useQueryState<Layout>('layout', initialLayout, ['groups', 'models']);
  const [view, setView] = useQueryState<PriceView>('prices', 'real', ['real', 'listed']);
  const [search, setSearch] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [open, setOpen] = useState<Set<string>>(() => new Set(data.groups.filter(group => group.modelCount).slice(0, 1).map(group => group.name)));
  const [derivation, setDerivation] = useState<GroupModelPrice>();
  const [paid, setPaid] = useState<GroupModelPrice>();
  const [compare, setCompare] = useState<GroupModelPrice>();
  const [choosing, setChoosing] = useState<{ group: MarginGroup; row: MarginRow }>();
  const [testing, setTesting] = useState<GroupModelPrice>();
  // The newest quick test of each model in each group (the Test button at the right of its row).
  const tests = new Map((data.modelTests ?? []).map(test => [`${test.group}\u0000${test.model}`, test]));
  // Set-ups off: Use in my groups still opens the dialog to show the preview; its Set up stays off there.
  const setupOff = useChangeOff('setup', [data.upstream.platform]);
  const unit = data.upstream.funding.unit;
  const multipliers = new Map(data.groups.map(group => [group.name, group.multiplier]));
  // Raw panel amounts in the view shown, and in the panel's own unit (official prices are the panel's).
  const showListed = shower(unit, data.upstream.funding.unitsPerRawUnit);
  const showPrice = view === 'real' ? shower('USD', data.upstream.usdPerRawUnit) : showListed;
  const lastChange = (group: string) => changes.data?.find(change => change.group === group && change.change.kind === 'multiplier');
  const priceChange = (group: string, model: string) => changes.data?.find(change => change.group === group && change.model === model);
  const term = search.trim().toLowerCase();
  const filtering = Boolean(term) || show !== 'all';
  const matches = (price: GroupModelPrice) => (!term || price.model.toLowerCase().includes(term) || price.group.toLowerCase().includes(term))
    && (show === 'all' || (show === 'missing' && isMissing(price)) || (show === 'unconfirmed' && Boolean(price.listedOnly)) || (show === 'changed' && Boolean(priceChange(price.group, price.model))) || (show === 'uncatalogued' && !price.catalogModelId));
  const visible = data.prices.filter(matches);
  const counts = { missing: data.prices.filter(isMissing).length, unconfirmed: data.prices.filter(price => price.listedOnly).length, changed: data.prices.filter(price => priceChange(price.group, price.model)).length, uncatalogued: data.prices.filter(price => !price.catalogModelId).length };
  const toggle = (name: string) => setOpen(current => { const next = new Set(current); if (next.has(name)) next.delete(name); else next.add(name); return next; });
  const allOpen = data.groups.filter(group => group.modelCount).every(group => open.has(group.name));
  if (!data.groups.length) return <EmptyState title="No groups yet" description="Sync this provider to load groups and prices." />;

  /** Each of your groups that sells this model: the margin this price would give it, and whether it is served from here now. */
  const yours = (price: GroupModelPrice) => (margins.data?.groups ?? []).flatMap(group => group.rows
    .filter(row => price.catalogModelId ? row.catalogModelId === price.catalogModelId : modelKey(row.model) === modelKey(price.model))
    .map(row => ({
      id: group.group.id, name: group.group.name,
      margin: row.options.find(option => option.upstreamId === price.upstreamId && option.group === price.group)?.marginPct ?? null,
      serving: row.sources.some(source => source.upstreamId === price.upstreamId && source.group === price.group && source.share > 0),
    })));
  /** Whether any of your groups sells a model this provider group offers: only then can it be set up. */
  const usable = (name: string) => (margins.data?.groups ?? []).some(group => group.rows.some(row => row.options.some(option => option.upstreamId === data.upstream.id && option.group === name)));
  const yoursCell = (price: GroupModelPrice) => {
    const list = yours(price);
    return <td className="pd-yours">{list.length === 0 ? <span className="pd-muted">{margins.isLoading ? '…' : 'Not sold'}</span> : list.map(item => <span key={item.id} className={`pd-yours-chip pd-tone-${marginTone(item.margin)}${item.serving ? ' serving' : ''}`}
      title={item.serving ? `Serves your ${item.name} group now. Margin ${percent(item.margin)}.` : `Your ${item.name} group would make ${percent(item.margin)} on this price.`}>
      {item.serving && <Route size={11} aria-label="Serving now" />}{item.name}<b>{percent(item.margin)}</b>
    </span>)}</td>;
  };

  const modelCell = (price: GroupModelPrice) => {
    const moved = priceChange(price.group, price.model);
    // The price's own move (one key), else the largest of its keys' moves, named.
    const shown = shownMove(price);
    const move = shown?.move;
    return <td>
      <div className="pd-model"><span className={`pd-vendor-dot pd-vendor-${price.vendor}`} /><button type="button" className="mono pd-model-details" onClick={event => { event.stopPropagation(); setCompare(price); }} aria-label={`Price history for ${price.model} in ${price.group}`}>{price.model}</button><CopyButton text={price.model} /></div>
      {move ? <small className={`pd-block pd-was ${movePct(move).pct > 0 ? 'up' : 'down'}`} title={`${shown.key ? `${keyName(shown.key)}: ` : ''}${moveTitle(move, showPrice)}`}>{moveLabel(move)}{shown.key ? ` · ${keyName(shown.key)}` : ''}</small>
      : moved && <small className={`pd-block pd-was ${moved.changePct > 0 ? 'up' : 'down'}`} title={moved.note}>{moved.changePct > 0 ? 'Raised' : 'Cut'} {percent(moved.changePct)} on {dateTime(moved.at)}{moved.silent ? ' (silently)' : ''}</small>}
      {!price.catalogModelId && <small className="pd-block"><Badge tone="warning">Not in catalog</Badge></small>}
    </td>;
  };
  const priceCells = (price: GroupModelPrice) => <>
    {/* The price really used: what the logs charge when they disagree with the list, which shows on hover. */}
    {view === 'real'
      ? <PriceCell prices={price.real} listed={price.charged && !price.seller ? realCost(price.listed, data.upstream.usdPerRawUnit) : undefined} empty={price.listedOnly ? `${NO_REQUESTS_YET}: the price list here is a placeholder` : undefined} />
      : <PriceCell prices={price.charged?.prices ?? price.listed} listed={price.charged && !price.seller ? price.listed : undefined} currency={unit} scale={data.upstream.funding.unitsPerRawUnit} />}
    <TestCells test={tests.get(`${price.group}\u0000${price.model}`)} />
    {yoursCell(price)}
    <td onClick={event => event.stopPropagation()}><SourceBadge price={price} upstreamName={data.upstream.name} onOpen={() => setDerivation(price)} /></td>
    <td className="pd-row-test" onClick={event => event.stopPropagation()}>
      <button className="button button-secondary pd-button-sm" onClick={() => setTesting(price)} disabled={Boolean(price.notServed)}
        title={price.notServed ? 'The panel said it does not serve this model in this group.' : `Test ${price.model}, as Test prices does: its price from the panel’s logs, then latency, time to the first token, the cache and the speed, with a few paid requests`}>
        <Timer size={13} /> Test
      </button>
    </td>
  </>;
  /** Whether a price gets a second line: what sellers charged (never beside “No requests yet”), or how many keys paid it. */
  const hasPaid = (price: GroupModelPrice) => (Boolean(price.seller) && !unpaid(price)) || (price.byKey?.length ?? 0) >= 2;
  /** The second line, under the price and the test's figures; `lead` empty cells before them. A click opens the same details as the row. */
  const paidRow = (price: GroupModelPrice, lead: number) => hasPaid(price) && <tr className="pd-paid-row pd-clickable" onClick={() => setCompare(price)}>
    {Array.from({ length: lead }, (_, index) => <td key={index} />)}
    <td colSpan={5}><PaidLine price={price} groupMultiplier={multipliers.get(price.group)} showListed={showListed} onOpen={() => setPaid(price)} /></td>
    <td /><td /><td />
  </tr>;
  const priceHead = <>
    <th title={view === 'real' ? 'Per 1M tokens, what you really pay: input and output, then the cache’s read and write.' : 'Per 1M tokens, the panel’s own prices: input and output, then the cache’s read and write.'}>Price per 1M</th>
    <th className="align-right" title="Median time to a complete response in the latest test.">Latency</th>
    <th className="align-right" title="Time to first token (median) in the latest test.">TTFT</th>
    <th className="align-right" title="Share of repeated prompt tokens served from cache in the latest test.">Cache</th>
    <th className="align-right" title="Output tokens per second after the first token in the latest test.">Speed</th>
    <th title="Your groups that sell this model, with the margin this price gives them. A route mark means it serves that group now.">In your groups</th><th>Price from</th>
    <th className="pd-row-test"><span className="sr-only">Quick test</span></th>
  </>;

  // Index the active view once per search instead of rescanning all prices for each model.
  const buckets = new Map<string, GroupModelPrice[]>();
  for (const price of visible) {
    const key = layout === 'models' ? price.model : price.group;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(price); else buckets.set(key, [price]);
  }
  const byModel = layout !== 'models' ? [] : [...buckets].sort(([a], [b]) => a.localeCompare(b)).map(([model, rows]) => {
    rows.sort((left, right) => (rankCost(left) ?? Infinity) - (rankCost(right) ?? Infinity));
    const priced = rows.filter(price => rankCost(price) !== null);
    return { model, rows, cheapest: priced.length > 1 ? priced[0] : undefined };
  });

  return <>
    <Card className="pd-toolbar-card">
      <Toolbar end={<Segmented label="Prices shown" value={view} onChange={setView} options={[{ id: 'real', label: 'Real cost (USD)' }, { id: 'listed', label: `Listed (${symbol(unit)})` }]} />}>
        <Segmented label="Layout" value={layout} onChange={setLayout} options={[{ id: 'groups', label: 'By group' }, { id: 'models', label: 'By model' }]} />
        <SearchField label="Search models" placeholder="Model or group" value={search} onChange={setSearch} count={visible.length} />
        <select className="compact-select" value={show} onChange={event => setShow(event.target.value as Show)} aria-label="Show">
          <option value="all">All prices ({data.prices.length})</option>
          <option value="missing" disabled={!counts.missing}>Missing price ({counts.missing})</option>
          <option value="unconfirmed" disabled={!counts.unconfirmed}>{LISTED_ONLY} ({counts.unconfirmed})</option>
          <option value="changed" disabled={!counts.changed}>Price changed ({counts.changed})</option>
          <option value="uncatalogued" disabled={!counts.uncatalogued}>Not in catalog ({counts.uncatalogued})</option>
        </select>
        {layout === 'groups' && !filtering && <Button variant="ghost" onClick={() => setOpen(allOpen ? new Set() : new Set(data.groups.filter(group => group.modelCount).map(group => group.name)))}>{allOpen ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />} {allOpen ? 'Collapse all' : 'Expand all'}</Button>}
      </Toolbar>
    </Card>
    <details className="pd-hint pd-table-hint pd-explain">
      <summary>{view === 'real' ? `Real cost · ${usd(data.upstream.usdPerUnit)} per ${symbol(unit)}1 of balance` : `Listed prices · ${unit}, including group multiplier`} · How prices work</summary>
      <p>Token prices are per million. Select a model for price history and margins. Latency, time to first token (TTFT), cache hits and speed come from its latest test.</p>
      {data.prices.some(price => price.seller) ? <p>Marketplace prices use the last 4 hours of billed requests. Select “paid ×” to see each channel’s multiplier against the official price.</p>
        : data.prices.some(price => price.charged) && <p>When charges differ from the price list by at least {CHARGED_MISMATCH_PCT}%, the 4-hour billing average takes precedence.</p>}
    </details>

    {!visible.length ? filtering
      ? <EmptyState title="No models match" description="No prices match this model, group or status." action={<Button variant="secondary" onClick={() => { setSearch(''); setShow('all'); }}>Clear filters</Button>} />
      : <EmptyState title="No model prices yet" description="Sync the provider or run model discovery for groups with no listed models." />
    : layout === 'models' ? <Card className="table-card"><div className="data-table-wrap"><table className="data-table pd-by-model">
      <thead><tr><th>Model</th><th>Group</th>{priceHead}</tr></thead>
      {byModel.map(block => <tbody key={block.model} className="pd-model-block">{block.rows.map((price, index) => <Fragment key={`${price.group}/${price.model}`}>
        <tr className={`pd-clickable${hasPaid(price) ? ' pd-has-paid' : ''}`} onClick={() => setCompare(price)} title="Price history and details">
          {index === 0 ? modelCell(price) : <td className="pd-model-repeat" aria-label={price.model} />}
          <td><span className="pd-group">{price.group}</span> <span className="pd-muted">{multiplier(multipliers.get(price.group))}</span>{block.cheapest === price && <> <Badge tone="success">Cheapest</Badge></>}</td>
          {priceCells(price)}
        </tr>
        {paidRow(price, 2)}
      </Fragment>)}</tbody>)}
    </table></div></Card>
    : <div className="pd-group-list">{data.groups.map(group => {
      const models = buckets.get(group.name) ?? [];
      if (filtering && !models.length) return null;
      const expanded = models.length > 0 && (filtering || open.has(group.name));
      const change = lastChange(group.name);
      const total = data.prices.filter(price => price.group === group.name);
      return <Card key={group.name} className={`pd-group-row${expanded ? ' open' : ''}`}>
        <div className="pd-group-top">
        <button className="pd-group-summary" onClick={() => toggle(group.name)} disabled={!models.length || filtering} aria-expanded={expanded}>
          <ChevronRight className="pd-chevron" size={16} />
          <span className="pd-group">{group.name}</span>
          <span className="pd-group-mult" title="This group’s multiplier">{multiplier(group.multiplier)}</span>
          {change && change.change.kind === 'multiplier' && <small className={`pd-was ${change.changePct > 0 ? 'up' : 'down'}`} title={change.note}>was {multiplier(change.change.from)} until {dateTime(change.at)}</small>}
          <span className="pd-group-desc">{group.description || <span className="pd-muted">—</span>}</span>
          {group.source === 'api' ? <Badge>From panel</Badge> : <Badge tone="info">From logs</Badge>}
          <span className="pd-muted pd-group-count">{filtering ? `${models.length} of ${total.length} match` : `${total.length} model${total.length === 1 ? '' : 's'}`}{!filtering && total.some(isMissing) ? ` · ${total.filter(isMissing).length} missing` : ''}</span>
        </button>
        {usable(group.name) && <button className="button button-secondary pd-button-sm pd-group-use" onClick={() => onSetup(group.name)} title={setupOff ? `See what it would do. ${setupOff}` : `Buy from ${group.name} for one of your groups: the key, the account and the routing are set up for you`}><PlugZap size={13} /> Use in my groups</button>}
        </div>
        {expanded && <div className="data-table-wrap"><table className="data-table pd-group-models">
          <thead><tr><th>Model</th>{priceHead}</tr></thead>
          <tbody>{models.map(price => <Fragment key={price.model}>
            <tr className={`pd-clickable${hasPaid(price) ? ' pd-has-paid' : ''}`} onClick={() => setCompare(price)} title="Price history and details">{modelCell(price)}{priceCells(price)}</tr>
            {paidRow(price, 1)}
          </Fragment>)}</tbody>
        </table></div>}
      </Card>;
    })}</div>}
    <QuickTestModal upstream={data.upstream} item={testing} onClose={() => setTesting(undefined)} onNotice={onNotice} />
    <PaidModal price={paid} upstreamName={data.upstream.name} groupMultiplier={paid ? multipliers.get(paid.group) : null} show={showPrice} showListed={showListed} real={view === 'real'} onClose={() => setPaid(undefined)} />
    <DerivationModal price={derivation} upstreamName={data.upstream.name} onClose={() => setDerivation(undefined)} currency={unit} scale={data.upstream.funding.unitsPerRawUnit} />
    <PriceCompareModal price={compare} data={data} onClose={() => setCompare(undefined)} onChoose={(group, row) => { setCompare(undefined); setChoosing({ group, row }); }} />
    <ModelRoutingModal group={choosing?.group} row={choosing?.row} onClose={() => setChoosing(undefined)} onNotice={onNotice} />
  </>;
}

/** What the last sync read: the requests it saw, then the panel pages it asks for. */
function SyncTab({ data }: { data: UpstreamDetail }) {
  const [derivedOnly, setDerivedOnly] = useState(false);
  const { live } = useDashboardMode();
  const logs = useLogs(data.upstream.id, { derivedOnly });
  return <div className="pd-stack">
    <Card className="table-card">
      <div className="pd-card-head"><div><h2>Usage logs</h2><p>The most recent requests the sync read from this panel{logs.data ? `: ${logs.data.total} rows` : ''}. Prices the panel does not list are worked out from these.</p></div>
        <label className="pd-check"><input type="checkbox" checked={derivedOnly} onChange={event => setDerivedOnly(event.target.checked)} /> Only logs used to work out a price</label></div>
      {logs.isLoading ? <LoadingState shape="table" /> : logs.isError ? <ErrorState error={logs.error} retry={() => void logs.refetch()} /> : !logs.data!.items.length ? <EmptyState title="No logs" description="No consumption logs were read in the last sync." /> : <div className="data-table-wrap"><table className="data-table">
        <thead><tr><th>Time</th><th>Group</th><th>Model</th><th className="align-right">Input</th><th className="align-right">Output</th><th className="align-right">Cache read</th><th className="align-right">Cache write</th><th className="align-right">Charged</th><th className="align-right">Real cost</th><th>Used for</th></tr></thead>
        <tbody>{logs.data!.items.map(log => <tr key={log.id}>
          <td>{dateTime(log.at)}{log.test && <span className="pd-block" title="Sent by a price, quick or speed test from this dashboard"><Badge tone="info">Test</Badge></span>}</td>
          <td><span className="pd-group">{log.group}</span>{log.channel && <small className="pd-muted pd-block mono" title="The seller channel that served it">{channelName({ id: log.channel.id ?? null, name: log.channel.name ?? null })}</small>}</td>
          <td className="mono">{log.model}{log.key && (log.key.id || log.key.name) && <small className="pd-muted pd-block" title="The key it used on this panel">{keyName({ key: log.key.id ?? log.key.name!, name: log.key.name ?? null })}</small>}</td>
          <td className="align-right mono">{count(log.inputTokens)}</td><td className="align-right mono">{count(log.outputTokens)}</td>
          <td className="align-right mono">{count(log.cacheReadTokens)}</td><td className="align-right mono">{count(log.cacheWriteTokens)}</td>
          <td className="align-right mono">{amount(log.chargedQuotaUsd * data.upstream.funding.unitsPerRawUnit, data.upstream.funding.unit)}{log.marketplace?.multiplier !== undefined && <small className="pd-muted pd-block" title={log.marketplace.officialInput !== undefined ? `The seller’s multiplier of the official input price, ${amount(log.marketplace.officialInput * data.upstream.funding.unitsPerRawUnit, data.upstream.funding.unit)} per 1M` : 'The seller’s multiplier of the official price'}>seller {multiplier(log.marketplace.multiplier)}</small>}</td>
          <td className="align-right mono">{usd(log.chargedQuotaUsd * data.upstream.usdPerRawUnit)}</td>
          <td>{log.usedFor ? <Badge tone="info">Price of {log.model}</Badge> : <span className="pd-muted">—</span>}</td>
        </tr>)}</tbody>
      </table></div>}
    </Card>
    <Card className="pd-endpoints">
      <div className="pd-card-head flush"><div><h2>What a sync reads from this {platformLabels[data.upstream.platform]} panel</h2><p>Read-only requests, signed in as your account. Nothing on the panel is changed.</p></div></div>
      <ul>{data.endpoints.map(endpoint => <li key={`${endpoint.path} ${endpoint.note}`}><code>GET {endpoint.path}</code><span>{endpoint.note}</span></li>)}</ul>
      {!live && <p className="pd-hint">In this demo the replies come from sample data shaped exactly like a real {platformLabels[data.upstream.platform]} panel’s, and go through the same code that will read a live one.</p>}
    </Card>
  </div>;
}
