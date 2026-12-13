import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Info, KeyRound, Pencil, RefreshCw, Search, SlidersHorizontal, Trash2 } from 'lucide-react';
import type { MarginGroup, MarginRow, OwnAccount, OwnPlatform, ProviderKey } from '@kineticrouter/portal-contract/upstreams';
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { MarginBadge } from '../components/ProviderUi';
import { CopyButton, Fact, FactStrip, ProviderGroupName, ReportNotes, SourceLine, Toolbar } from '../components/Layout';
import { RoutingModal } from '../components/RoutingModal';
import type { Notify } from '../components/Toast';
import { ModelRoutingModal } from '../components/ModelRoutingModal';
import { SettingsModal } from '../components/SettingsModal';
import { SectionBar } from './sections';
import { IGNORED_RULE_TEXT } from '../components/ModelRoutingModal';
import { pricedFor, supportsModelRouting, unknownCostNames } from '@kineticrouter/upstream-client';
import { SIMPLE_MODE, ownBackgroundLines, useMargins, useOwn, useRefreshOwn, useSetAccountGroup, useSetAccountKey } from '../lib/upstreams';
import { domainOnly, hostLabel, originOrNull } from '../lib/addresses';
import { balance, count, money, multiplier, percent, relative, unknownCostText, usd } from '../lib/format';
import { EffectMargin } from '../components/ChangeSteps';
import { keyName } from '../lib/paid';
import { RemoveAccountsModal, pausedAccounts } from '../components/RemoveAccountsModal';
import { useQueryState } from '../lib/query-state';

const priceSourceLabels = { group: 'Group price', channel: 'Channel price', catalogue: 'Catalogue price' } as const;

/**
 * The quick filters of My groups (12 Dec 2026): the models to act on, across
 * every group. The choice is kept in the address.
 */
type RowShow = 'all' | 'losing' | 'unknown' | 'cheaper';
const ROW_SHOWS: ReadonlyArray<{ id: Exclude<RowShow, 'all'>; label: string; title: string; keeps(row: MarginRow): boolean }> = [
  { id: 'losing', label: 'Losing money', title: 'Models that cost you more than they earn, at today’s prices', keeps: row => row.coverage === 'full' && row.margin.blended !== null && row.margin.blended < 0 },
  { id: 'unknown', label: 'Cost unknown', title: 'Models whose cost is not known, or known for only some of the providers serving them', keeps: row => row.coverage !== 'full' || !row.cost },
  { id: 'cheaper', label: 'Cheaper source', title: 'Models another provider group would serve for less than what serves them now', keeps: row => Boolean(row.alternative) },
];
const ROW_SHOW_IDS: readonly RowShow[] = ['all', ...ROW_SHOWS.map(entry => entry.id)];
const needsGroup = (account: OwnAccount) => Boolean(account.match.upstreamId && !account.match.group);
/** Where an account's provider group comes from, in a few words (the full reason is its hover). */
const groupSourceLabels: Record<NonNullable<OwnAccount['match']['groupSource']>, string> = {
  created: 'its key was made there', manual: 'chosen by you', billing_snapshot: 'from billing snapshot',
  group_check: 'checked with its key', key_logs: 'from its key’s logs', single_group: 'only group',
};
/** The key's own answer that overrode your choice, as the conflict line names it. */
const conflictSource = (account: OwnAccount) => account.match.groupSource === 'group_check' ? 'Sub2API’s check of its key' : 'Sub2API’s billing snapshot';
/** Groups a choice of yours would replace: one from the key's logs, or your own. The key's own answer wins over a choice, and the panel's only group needs none. */
const changeable = (account: OwnAccount) => account.match.groupSource === 'key_logs' || account.match.groupSource === 'manual';
/** The hover of where a group comes from: its reason, and for a group check when it was asked (or found, when later checks failed). */
function sourceTitle(match: OwnAccount['match']): string {
  const check = match.check;
  if (match.groupSource !== 'group_check' || !check) return match.reason;
  return `${match.reason} (${check.lastFound ? `found ${relative(check.lastFound.at)}, asked again ${relative(check.at)}` : `checked ${relative(check.at)}`})`;
}

/**
 * Your Sub2API in one fact (13.1): its version, how it runs, and whether it
 * ties admin sessions to their IP and browser, all read from it. Simple mode
 * is a warning: groups do not limit which accounts serve there, so set-ups and
 * changes to who serves a model are refused. With background work on (Stage
 * 4), a third line says how reading it in the background goes: when it last
 * read, or since when and why it fails, and an ops list the key could not
 * read. This is that fact's home; Needs attention links here.
 */
export function OwnFact({ platform }: { platform: OwnPlatform }) {
  const simple = platform.runMode === 'simple' || platform.groups.some(group => group.routingMissing);
  const mode = simple ? 'Simple mode' : platform.runMode === 'standard' ? 'Standard mode' : 'Run mode not known';
  const binding = platform.sessionBinding === true ? 'session binding on' : platform.sessionBinding === false ? 'session binding off' : 'session binding not known';
  const background = ownBackgroundLines(platform.background);
  return <Fact label="Your Sub2API" value={<span className="mono">{platform.version ?? 'Version not known'}</span>}
    title="Read from your Sub2API: the version from its public settings, the run mode from your admin profile, session binding from its admin settings. The dashboard’s changes were checked against Sub2API 0.2.26."
    helper={<><b className={simple ? 'pd-text-warning' : undefined}>{mode}</b> · {binding}{simple && <span className="pd-text-warning pd-block">{SIMPLE_MODE} Set-ups and changes to who serves a model are refused.</span>}
      {background.status && <span className={`pd-block${background.status.danger ? ' pd-text-danger' : ''}`} data-background="status">{background.status.text}</span>}
      {background.ops && <span className="pd-block pd-text-warning" data-background="ops">{background.ops}</span>}</>} />;
}

/** Where the selling side comes from, and a way to read it again. Shared by both views of My groups. */
function OwnSource({ platform, onNotice }: { platform: OwnPlatform; onNotice(message: string): void }) {
  const refresh = useRefreshOwn();
  return <>
    <span className="pd-muted pd-toolbar-note">From your Sub2API <span className="mono">{platform.baseUrl.replace(/^https?:\/\//, '')}</span>, read {relative(platform.syncedAt)}</span>
    <Button variant="secondary" onClick={() => refresh.mutate(undefined, { onSuccess: () => onNotice('Read your Sub2API again.') })} disabled={refresh.isPending}><RefreshCw className={refresh.isPending ? 'spin' : ''} size={14} /> Read again</Button>
  </>;
}

/**
 * Your Sub2API groups: what each model earns at your credit price, what the
 * providers serving it charge after your top-ups, and who those providers are.
 */
export function GroupsSection({ onNotice }: { onNotice: Notify }) {
  const margins = useMargins();
  const own = useOwn();
  const { hash } = useLocation();
  const [creditOpen, setCreditOpen] = useState(false);
  const [serving, setServing] = useState<{ group: MarginGroup; row: MarginRow }>();
  const [routing, setRouting] = useState<string>();
  const [find, setFind] = useState('');
  const [rowShow, setRowShow] = useQueryState<RowShow>('show', 'all', ROW_SHOW_IDS);
  const ready = Boolean(margins.data && own.data);
  // A link such as …/margins#group-3 lands on that group.
  useEffect(() => { if (ready && hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' }); }, [ready, hash]);
  if (margins.isLoading || own.isLoading) return <><SectionBar view="margins" /><LoadingState shape="panels" /></>;
  if (margins.isError || own.isError) return <><SectionBar view="margins" /><ErrorState error={margins.error ?? own.error} retry={() => { void margins.refetch(); void own.refetch(); }} /></>;
  const report = margins.data!;
  const platform = own.data!;
  const { total } = report;
  const needGroup = platform.accounts.filter(needsGroup);
  const knownRevenue = total.revenue - total.unknownCostRevenue;
  const term = find.trim().toLowerCase();
  const filter = ROW_SHOWS.find(entry => entry.id === rowShow);
  const filtering = Boolean(term) || Boolean(filter);
  const rowMatches = (row: MarginRow) => (!term || row.model.toLowerCase().includes(term)) && (!filter || filter.keeps(row));
  const allRows = report.groups.flatMap(group => group.rows);
  const searched = allRows.filter(row => !term || row.model.toLowerCase().includes(term));
  const matching = report.groups.map(group => ({ group, rows: group.rows.filter(rowMatches) })).filter(entry => !filtering || entry.rows.length > 0);
  const matchCount = matching.reduce((sum, entry) => sum + entry.rows.length, 0);
  const jumpTo = (groupId: string) => document.getElementById(`group-${groupId}`)?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });

  return <>
    <SectionBar view="margins"><OwnSource platform={platform} onNotice={onNotice} /></SectionBar>
    <ReportNotes report={report} />

    <FactStrip>
      <Fact wide label="Your credit price" action={<button className="pd-fact-edit" onClick={() => setCreditOpen(true)}><Pencil size={12} /> Change</button>}
        value={`${money(report.sell.paid)} for ${report.sell.credits.toLocaleString('en-US')} credits`}
        helper={<>You earn <b>{usd(report.revenuePerCredit)}</b> for every credit a customer spends. Each group’s multiplier scales what it charges.</>} />
      <Fact label={`Revenue · last ${report.days} days`} value={balance(total.revenue)} helper={`${total.requests.toLocaleString('en-US')} requests`} />
      <Fact label="Paid to providers" value={balance(total.cost)} helper={total.unknownCostRequests ? `${total.unknownCostRequests.toLocaleString('en-US')} requests with unknown cost left out` : 'Every request priced'} />
      <Fact label="Profit" value={<span className={total.profit < 0 ? 'pd-text-danger' : ''}>{balance(total.profit)}</span>} helper={total.unknownCostRequests ? `On ${balance(knownRevenue)} of revenue with known cost` : 'Revenue minus provider cost'} />
      <Fact label="Margin" value={total.marginPct === null ? '—' : percent(total.marginPct)} helper="Profit as a share of revenue" />
      <OwnFact platform={platform} />
    </FactStrip>

    {needGroup.length > 0 && <div className="pd-banner pd-banner-warning" role="status">
      <AlertTriangle size={17} />
      <div><strong>{needGroup.length} upstream account{needGroup.length === 1 ? ' needs its' : 's need their'} provider group</strong><span>Until you choose it, the traffic through {needGroup.length === 1 ? 'that account' : 'those accounts'} has no known cost.</span></div>
      <Link className="pd-link" to="/admin/providers/accounts">Choose <ArrowRight size={13} /></Link>
    </div>}

    {report.groups.length > 0 && <Card className="pd-toolbar-card pd-groups-bar">
      <Toolbar end={<>
        <span className="pd-muted pd-toolbar-note" aria-live="polite">{filtering ? `${matchCount} of ${allRows.length} models` : `${allRows.length} models in ${report.groups.length} group${report.groups.length === 1 ? '' : 's'}`}</span>
        {report.groups.length > 1 && <select className="compact-select" value="" onChange={event => { if (event.target.value) jumpTo(event.target.value); }} aria-label="Go to a group">
          <option value="">Go to a group…</option>{report.groups.map(group => <option key={group.group.id} value={group.group.id}>{group.group.name} {multiplier(group.group.multiplier)}</option>)}
        </select>}
      </>}>
        <label className="search-field pd-search"><Search size={15} /><input value={find} onChange={event => setFind(event.target.value)} placeholder="Find a model in every group" aria-label="Find a model" /></label>
        <div className="pd-chips pd-groups-chips" role="group" aria-label="Show">
          <button type="button" className={`pd-chip${rowShow === 'all' ? ' active' : ''}`} aria-pressed={rowShow === 'all'} onClick={() => setRowShow('all')}>All <b>{searched.length}</b></button>
          {ROW_SHOWS.map(entry => {
            const count = searched.filter(entry.keeps).length;
            return <button key={entry.id} type="button" className={`pd-chip pd-groups-chip-${entry.id}${rowShow === entry.id ? ' active' : ''}`} aria-pressed={rowShow === entry.id} title={entry.title}
              disabled={!count && rowShow !== entry.id} onClick={() => setRowShow(rowShow === entry.id ? 'all' : entry.id)}>{entry.label} <b>{count}</b></button>;
          })}
        </div>
      </Toolbar>
    </Card>}

    {report.groups.length === 0 ? <EmptyState title="No groups" description="Your Sub2API has no groups yet." />
      : !matching.length ? <Card><EmptyState title="No models match" description="Change the search or the filter." action={<Button variant="secondary" onClick={() => { setFind(''); setRowShow('all'); }}>Show every model</Button>} /></Card>
      : matching.map(({ group, rows }) => <GroupCard key={group.group.id} group={group} rows={rows} filtering={filtering} blend={report.blend} days={report.days} onRouting={() => setRouting(group.group.id)} onModel={row => setServing({ group, row })} />)}
    <SourceLine>What you earn is from your Sub2API’s prices and your credit price. Your cost is what the providers serving each model really charge after your top-ups: where their logs show it, the average of what your requests paid in the last 4 hours, at the price of the key each upstream account uses when that is known (<Link className="pd-link" to="/admin/providers/accounts">Upstream accounts</Link>).</SourceLine>

    <SettingsModal open={creditOpen} focus="credit" onClose={() => setCreditOpen(false)} />
    <ModelRoutingModal group={serving?.group} row={serving?.row} onClose={() => setServing(undefined)} onNotice={onNotice} />
    <RoutingModal group={platform.groups.find(group => group.id === routing)} platform={platform} onClose={() => setRouting(undefined)} onSaved={message => { setRouting(undefined); onNotice(message); }} />
  </>;
}

/** One of your groups. `rows` are the models the search and filter leave (all of them when not filtering). */
function GroupCard({ group, rows, filtering, blend, days, onRouting, onModel }: { group: MarginGroup; rows: MarginRow[]; filtering: boolean; blend: { input: number; output: number }; days: number; onRouting(): void; onModel(row: MarginRow): void }) {
  const ownChoices = group.rows.filter(row => row.routingMode === 'model').length;
  const { routing } = group.group;
  const realised = group.realised;
  // Only margins whose cost is complete: a partial one leaves a provider out.
  const margins = group.rows.filter(row => row.coverage === 'full').map(row => row.margin.blended).filter((value): value is number => value !== null);
  const low = margins.length ? Math.min(...margins) : null, high = margins.length ? Math.max(...margins) : null;
  return <Card className="pd-group-card" id={`group-${group.group.id}`}>
    <header className="pd-group-head">
      <div>
        <div className="pd-title-row"><h2>{group.group.name}</h2><span className="pd-group-mult" title="This group’s multiplier">{multiplier(group.group.multiplier)}</span><Badge>{group.group.platform}</Badge>{group.group.exclusive && <Badge tone="info">Exclusive</Badge>}{group.group.subscription && <Badge tone="warning">Subscription</Badge>}</div>
        <p className="pd-muted">{group.group.description ? `${group.group.description} ` : ''}{group.rows.length} model{group.rows.length === 1 ? '' : 's'}{low !== null && <>, margin {low === high ? percent(low) : `${percent(low)} to ${percent(high)}`} at today’s prices</>}.</p>
        <div className="pd-served">
          <span className="pd-served-label">Served by</span>
          {routing.sources.length ? routing.sources.map(source => <span key={`${source.upstreamId}/${source.group}`} className="pd-served-chip"><ProviderGroupName upstreamId={source.upstreamId} upstreamName={source.upstreamName} group={source.group} to={`/admin/providers/${source.upstreamId}`} /><b title="Share of this group’s traffic">{source.share}%</b></span>) : <span className="pd-text-warning">no known provider</span>}
          {routing.unknownShare > 0 && <span className="pd-served-chip pd-served-unknown" title="Accounts that match no provider, or whose provider group is not chosen yet">Unknown cost<b>{routing.unknownShare}%</b></span>}
          <span className="pd-muted">{routing.mode === 'manual' ? 'Set by you for the whole group' : 'Found from your traffic'}{ownChoices ? `, ${ownChoices} model${ownChoices === 1 ? '' : 's'} set on their own` : ''}</span>
          <button className="pd-link" onClick={onRouting}><Pencil size={12} /> Edit</button>
        </div>
      </div>
      <div className="pd-realised">
        <span className="pd-muted">Profit · last {days} days</span>
        <strong className={realised.profit < 0 ? 'pd-text-danger' : ''}>{balance(realised.profit)}</strong>
        <small>{balance(realised.revenue)} earned − {balance(realised.cost)} paid <MarginBadge value={realised.marginPct} /></small>
        {realised.unknownCostRequests > 0 && <small className="pd-text-warning">{realised.unknownCostRequests.toLocaleString('en-US')} requests with unknown cost</small>}
      </div>
    </header>
    {group.rows.length === 0 ? <p className="pd-muted pd-pad">This group sells no models yet.</p> : <div className="data-table-wrap"><table className="data-table pd-margin-table">
      {filtering && <caption className="pd-table-caption">{rows.length} of {group.rows.length} model{group.rows.length === 1 ? '' : 's'} in this group match</caption>}
      <thead><tr>
        <th>Model</th>
        <th className="align-right">Customer pays<small>credits per 1M, in / out</small></th>
        <th className="align-right">You earn<small>$ per 1M, in / out</small></th>
        <th className="align-right">Your cost<small>$ per 1M, in / out</small></th>
        <th title={`Blended is ${blend.input} input : ${blend.output} output`}>Margin<small>blended {blend.input}:{blend.output}, then each part</small></th>
        <th>Served by<small>click to choose providers</small></th>
        <th>Cheaper source</th>
      </tr></thead>
      <tbody>{rows.map(row => <MarginRowView key={row.model} row={row} routable={supportsModelRouting(group.group.platform)} onEdit={() => onModel(row)} />)}</tbody>
    </table></div>}
  </Card>;
}

/** Input and output side by side, or the one price of a per-call model. */
function Pair({ first, second }: { first: ReactNode; second?: ReactNode }) {
  return <span className="pd-pair"><span>{first}</span>{second !== undefined && <><i>/</i><span>{second}</span></>}</span>;
}

/**
 * Why a row's cost and margin are not shown, in the words a change preview
 * uses: whose cost is known, and whose is not known yet.
 */
function partialNote(row: MarginRow): string {
  const known = row.sources.filter(source => pricedFor(source.real, row.billing) && source.share > 0).map(source => `${source.upstreamName} · ${source.group} (${source.share}%)`).join(', ');
  const unknown = unknownCostNames(row);
  return `Known cost: ${known} only.${unknown.length ? ` ${unknownCostText(unknown)}.` : ''}${row.unknownShare > 0 ? ` ${row.unknownShare}% of this model’s traffic goes through accounts with no known provider.` : ''}`;
}

function MarginRowView({ row, routable, onEdit }: { row: MarginRow; routable: boolean; onEdit(): void }) {
  const perCall = row.billing === 'per_request';
  const coverageNote = row.coverage === 'none' ? 'No provider price is known for the sources serving this model.'
    : row.coverage === 'partial' ? partialNote(row) : undefined;
  // A partial cost leaves a provider out: its cost and margin are not shown, as in the change previews.
  const partial = row.coverage === 'partial';
  const parts = ([['in', row.margin.input], ['out', row.margin.output], ['cache', row.margin.cacheRead]] as const).filter(([, value]) => value !== null);
  return <tr>
    <td>
      <div className="pd-model"><span className={`pd-vendor-dot pd-vendor-${row.vendor}`} /><span className="mono">{row.model}</span><CopyButton text={row.model} /></div>
      <small className="pd-muted pd-block">{priceSourceLabels[row.priceSource]}{perCall ? ', per call' : ''}</small>
    </td>
    <td className="align-right mono">{perCall ? <Pair first={usd(row.credits.perRequest)} /> : <Pair first={usd(row.credits.input)} second={usd(row.credits.output)} />}</td>
    <td className="align-right mono">{perCall ? <Pair first={usd(row.revenue.perRequest)} /> : <Pair first={usd(row.revenue.input)} second={usd(row.revenue.output)} />}</td>
    <td className="align-right mono">{!row.cost || row.coverage === 'none' ? <span className="pd-text-warning" title={coverageNote}>unknown</span>
      : partial ? <><span className="pd-muted">Not known yet</span><span className="pd-partial" title={coverageNote}><Info size={12} /></span></>
      : perCall ? <Pair first={usd(row.cost.perRequest)} /> : <Pair first={usd(row.cost.input)} second={usd(row.cost.output)} />}</td>
    <td className="pd-margin-cell">
      {partial ? <EffectMargin side={{ cost: null, marginPct: null, unknownCost: unknownCostNames(row), unknownShare: row.unknownShare }} /> : <>
        <MarginBadge value={row.margin.blended} />
        {parts.length > 0 && <small className="pd-margin-parts">{parts.map(([name, value]) => <span key={name} className={value! < 0 ? 'pd-text-danger' : ''}>{name} {percent(value)}</span>)}</small>}
      </>}
    </td>
    <td className="pd-served-by">
      <button className="pd-served-edit" onClick={onEdit} title={`Choose which providers serve ${row.model} in this group`}>
        <span className="pd-served-list">
          {row.sources.filter(source => source.share > 0).map(source => <span key={`${source.upstreamId}/${source.group}`} className="pd-served-line">
            <ProviderGroupName upstreamId={source.upstreamId} upstreamName={source.upstreamName} group={source.group} size={13} />{row.routingMode !== 'model' && <b title="Share of this model’s traffic it served">{source.share}%</b>}
          </span>)}
          {row.sources.filter(source => source.role === 'backup').map(source => <span key={`${source.upstreamId}/${source.group}`} className="pd-served-line pd-served-backup" title="Used when every provider that is on is full or unavailable">
            <ProviderGroupName upstreamId={source.upstreamId} upstreamName={source.upstreamName} group={source.group} size={13} /><i>backup</i>
          </span>)}
          {!row.sources.some(source => source.share > 0) && <span className="pd-text-warning">No known provider</span>}
          {row.unknownShare > 0 && <span className="pd-served-line pd-muted">unknown <b>{row.unknownShare}%</b></span>}
          <small className={`pd-served-mode${row.routingMode === 'model' ? ' own' : ''}`}>{row.routingMode === 'model' ? 'Chosen by you' : row.routingMode === 'group' ? 'The group’s choice' : 'Sub2API decides'}</small>
          {row.composite
            ? <small className="pd-served-mode" title="A composite route in your Sub2API picks the platform for this model, so providers for it are chosen there, not here.">Composite route <span className="mono">{row.composite}</span></small>
            : row.routingRule && !routable ? <small className="pd-served-mode pd-text-warning" title={`Sub2API 0.2.26 routes by model in Claude groups only, so the Model Routing rule ${row.routingRule} has no effect in this group.`}>Rule <span className="mono">{row.routingRule}</span> · {IGNORED_RULE_TEXT}</small>
            : row.routingRule && row.routingRule !== row.model && <small className="pd-served-mode" title={`Your Sub2API’s Model Routing rule ${row.routingRule} covers this model, so providers for it are chosen in that rule, not here.`}>Rule <span className="mono">{row.routingRule}</span></small>}
        </span>
        <SlidersHorizontal size={14} />
      </button>
    </td>
    <td>{row.alternative ? <Link to={`/admin/providers/${row.alternative.upstreamId}`} className="pd-source-cell" title={`Costs ${usd(row.alternative.realBlended)} per 1M blended`}>
      <ProviderGroupName upstreamId={row.alternative.upstreamId} upstreamName={row.alternative.upstreamName} group={row.alternative.group} size={13} /><span>margin would be {percent(row.alternative.marginPct)}</span>
    </Link> : <span className="pd-muted">{row.cost && row.coverage === 'full' ? 'Already the cheapest' : '—'}</span>}</td>
  </tr>;
}

/**
 * The upstream accounts on your Sub2API, and which provider group each one
 * buys from. That link is what gives every request a cost.
 */
export function AccountsSection({ onNotice }: { onNotice(message: string): void }) {
  const own = useOwn();
  const setGroup = useSetAccountGroup();
  const [choice, setChoice] = useState<Record<string, string>>({});
  // The account whose group you are choosing again (Change group).
  const [changing, setChanging] = useState<string>();
  const [search, setSearch] = useState('');
  const [only, setOnly] = useState(false);
  // Delete paused accounts (asked for on 12 Dec 2026).
  const [removing, setRemoving] = useState(false);
  const status = (account: OwnAccount) => !account.match.upstreamId ? 'unknown' : !account.match.group ? 'group' : 'ok';
  const sorted = useMemo(() => [...(own.data?.accounts ?? [])].sort((left, right) => ({ group: 0, unknown: 1, ok: 2 })[status(left)] - ({ group: 0, unknown: 1, ok: 2 })[status(right)] || right.requests - left.requests), [own.data]);
  if (own.isLoading) return <><SectionBar view="accounts" /><LoadingState shape="table" /></>;
  if (own.isError) return <><SectionBar view="accounts" /><ErrorState error={own.error} retry={() => void own.refetch()} /></>;
  const platform = own.data!;
  const groupsOf = (upstreamId: string) => platform.providers.find(provider => provider.upstreamId === upstreamId)?.groups ?? [];
  const keysOf = (upstreamId: string | null) => upstreamId ? platform.providers.find(provider => provider.upstreamId === upstreamId)?.keys : undefined;
  const ownGroups = new Map(platform.groups.map(group => [group.id, group.name]));
  const term = search.trim().toLowerCase();
  const open = sorted.filter(account => status(account) !== 'ok').length;
  const paused = pausedAccounts(sorted);
  const rows = sorted.filter(account => (!only || status(account) !== 'ok') && (!term || `${account.name} ${account.baseUrl ?? ''} ${account.match.upstreamName ?? ''} ${account.key?.name ?? ''}`.toLowerCase().includes(term)));
  /** The group picker: Choose… for an account with no group, or Change group's, which can be cancelled. */
  const picker = (account: OwnAccount, again: boolean) => <div className="pd-account-pick">
    <select className="compact-select" value={choice[account.id] ?? ''} onChange={event => setChoice(current => ({ ...current, [account.id]: event.target.value }))} aria-label={`Provider group for ${account.name}`}>
      <option value="">Choose…</option>{groupsOf(account.match.upstreamId!).map(group => <option key={group.name} value={group.name}>{group.name} {multiplier(group.multiplier)}</option>)}
    </select>
    <Button variant="secondary" disabled={!choice[account.id] || (again && choice[account.id] === account.match.group && account.match.groupSource === 'manual') || setGroup.isPending} onClick={() => setGroup.mutate({ accountId: account.id, upstreamId: account.match.upstreamId!, group: choice[account.id]! }, { onSuccess: () => { setChanging(undefined); onNotice(`${account.name} buys from ${account.match.upstreamName} · ${choice[account.id]}.`); } })}>Save</Button>
    {again && <button type="button" className="pd-link" onClick={() => setChanging(undefined)}>Cancel</button>}
  </div>;

  return <>
    <SectionBar view="accounts"><OwnSource platform={platform} onNotice={onNotice} /></SectionBar>
    <Card className="table-card pd-accounts">
      <Toolbar end={<>
        <span className="pd-muted pd-toolbar-note">{rows.length === sorted.length ? `${sorted.length} accounts` : `${rows.length} of ${sorted.length} accounts`}</span>
        {paused.length > 0 && <Button variant="secondary" onClick={() => setRemoving(true)} title="Paused accounts get no requests: delete the ones you no longer need"><Trash2 size={14} /> Delete paused ({paused.length})</Button>}
      </>}>
        <label className="search-field pd-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search accounts or providers" aria-label="Search accounts" /></label>
        <label className="pd-check"><input type="checkbox" checked={only} onChange={event => setOnly(event.target.checked)} /> Only ones to finish ({open})</label>
      </Toolbar>
      {!rows.length ? <EmptyState title="No accounts match" description="Change the search or the filter." /> : <div className="data-table-wrap"><table className="data-table">
        <thead><tr><th>Account</th><th>In your groups</th><th>Base URL</th><th>Provider</th><th>Provider group<small>and the key it uses</small></th><th className="align-right">Requests · 7 days</th></tr></thead>
        <tbody>{rows.map(account => {
          const state = status(account);
          return <tr key={account.id}>
            <td><span className="mono">{account.name}</span>
              <small className="pd-muted pd-block">{account.platform} · {account.type}{account.schedulable === false && <> · <b className="pd-text-warning" title="Paused in your Sub2API: it sends this account no requests">paused</b></>}{account.madeHere && <> · <b className="pd-made" title={`Made by this dashboard ${relative(account.madeHere.at)}`}>made here</b>{!account.requests && <span title="Until it has traffic, its share of the group is counted as equal to the others for its first 7 days."> · new, no traffic yet</span>}</>}</small>
              {account.madeHere && <small className="pd-muted pd-block pd-made-key" title={`Serves ${account.madeHere.models.join(', ') || 'no models'}`}>Key {account.madeHere.keyName} <span className="mono">{account.madeHere.keyHint}</span>, serves {account.madeHere.models.length} model{account.madeHere.models.length === 1 ? '' : 's'}</small>}</td>
            <td>{account.groupIds.map(id => <span key={id} className="pd-group pd-group-space">{ownGroups.get(id) ?? id}</span>)}</td>
            <td className="mono pd-muted">{account.baseUrl?.replace(/^https?:\/\//, '') ?? '—'}</td>
            <td>{account.match.upstreamName ? <ProviderGroupName upstreamId={account.match.upstreamId!} upstreamName={account.match.upstreamName} size={16} to={`/admin/providers/${account.match.upstreamId}`} /> : <span className="pd-text-warning" title={account.match.reason}>Not in this dashboard</span>}
              {domainOnly(account) && <small className="pd-text-warning pd-block" title="Matched by domain only. Changes to it are refused until its address is one of the provider’s listed API addresses.">Add {hostLabel(originOrNull(account.baseUrl!) ?? account.baseUrl!)} to {account.match.upstreamName} first</small>}</td>
            <td>{state === 'group' || (state === 'ok' && changing === account.id)
              ? <>{picker(account, state === 'ok')}
                {/* What Sub2API's group check of the key said, when it was asked: why it is still to choose. */}
                {state === 'group' && account.match.check && <small className="pd-muted pd-block" title={`Checked ${relative(account.match.check.at)}`}>{account.match.reason}</small>}
                {account.match.note && <small className="pd-text-warning pd-block">{account.match.note}</small>}</>
              : state === 'ok'
                ? <span><span className="pd-group" title={account.match.reason}>{account.match.group}</span> <small className="pd-muted" title={sourceTitle(account.match)}>{account.match.groupSource ? groupSourceLabels[account.match.groupSource] : ''}</small>
                  {/* Below your choice in rank: the key's logs (or your own earlier choice) can be overridden here. */}
                  {changeable(account) && <> <button type="button" className="pd-link" aria-label={`Choose the provider group ${account.name} buys from`} onClick={() => { setChoice(current => ({ ...current, [account.id]: account.match.group ?? '' })); setChanging(account.id); }}>Change group</button></>}
                  {account.match.conflict && <small className="pd-text-warning pd-block">You chose {account.match.conflict.chosen}, but {conflictSource(account)} says {account.match.group}, so that is used.</small>}
                  {account.match.note && <small className="pd-text-warning pd-block">{account.match.note}</small>}</span>
                : <small className="pd-muted">{account.match.reason}</small>}
              <AccountKeyLine account={account} keys={keysOf(account.match.upstreamId)} onNotice={onNotice} /></td>
            <td className="align-right mono">{account.requests.toLocaleString('en-US')}</td>
          </tr>;
        })}</tbody>
      </table></div>}
    </Card>
    <RemoveAccountsModal open={removing} accounts={paused} onClose={() => setRemoving(false)} onNotice={onNotice} />
    <p className="pd-hint pd-source-line">Each account is matched to a provider by its base URL. Sub2API never shows account keys, so the provider group comes, in this order, from what the key itself says (Sub2API’s billing snapshot, or Sub2API asking a Sub2API provider with the account’s key, at most 10 accounts each time it is read), from you, from the key’s requests in the provider’s logs (Change group overrides them), or from the panel having only one group. Accounts made here are known for sure: the dashboard made their key. The provider key each account uses is matched from the same requests in your Sub2API and in the provider’s logs, or set by you; its costs then use that key’s prices, and its group fills in from that key’s requests. To add an account, open a provider and choose Use in my groups.</p>
  </>;
}

/**
 * The provider key an upstream account uses: matched automatically from the
 * same requests in your Sub2API's usage and the provider's logs, or set by
 * you (which wins). Its costs use that key's prices. Change offers the keys
 * the provider's logs show; "Match automatically" clears your choice. A
 * choice in this dashboard only: nothing is sent to either panel.
 */
export function AccountKeyLine({ account, keys, onNotice }: { account: OwnAccount; keys: ProviderKey[] | undefined; onNotice(message: string): void }) {
  const save = useSetAccountKey();
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState('');
  const upstreamId = account.match.upstreamId;
  const current = account.key ?? null;
  // A server that knows nothing of keys sends neither: nothing to show.
  if (!upstreamId || (account.key === undefined && keys === undefined)) return null;
  const options: ProviderKey[] = [...(keys ?? [])];
  if (current && !options.some(option => option.key === current.key)) options.unshift({ key: current.key, name: current.name, requests: 0, lastAt: current.at, models: [] });
  /** A key with the provider groups its requests billed to, the newest first: choosing the key by name is enough, its group follows. */
  const withGroups = (option: ProviderKey) => `${keyName(option)}${option.groups?.length ? ` (${option.groups.join(', ')})` : ''}`;
  // A provider whose logs name no keys: nothing to match or choose.
  if (!options.length) return null;
  const manual = current?.source === 'manual' ? current.key : '';
  const unchanged = choice === manual;
  const named = (key: string) => keyName(options.find(option => option.key === key) ?? { key, name: null });
  const submit = () => save.mutate({ accountId: account.id, input: { upstreamId, key: choice || null } }, {
    onSuccess: () => { setEditing(false); onNotice(choice ? `${account.name} uses ${named(choice)}. Its costs use that key’s prices.` : `${account.name}’s key is matched automatically again.`); },
    onError: error => onNotice(error.message),
  });
  if (editing) return <div className="pd-account-pick pd-account-key-pick">
    <select className="compact-select" value={choice} onChange={event => setChoice(event.target.value)} aria-label={`Provider key for ${account.name}`}>
      <option value="">Match automatically</option>
      {options.map(option => <option key={option.key} value={option.key}>{withGroups(option)}{option.requests ? ` · ${count(option.requests)} request${option.requests === 1 ? '' : 's'}, ${relative(option.lastAt)}` : ''}</option>)}
    </select>
    <Button variant="secondary" disabled={unchanged || save.isPending} onClick={submit}>Save</Button>
    <button type="button" className="pd-link" onClick={() => setEditing(false)}>Cancel</button>
  </div>;
  const title = !current
    ? `Not matched yet: it needs at least 3 of this account’s requests found in ${account.match.upstreamName ?? 'the provider'}’s logs, most of them on one key. Until then its costs use the group’s prices.`
    : current.source === 'auto'
      ? `Matched automatically: ${current.matched} of this account’s ${current.total} requests found in both logs used this key, the newest ${relative(current.at)}. Its costs use this key’s prices.`
      : `Set by you ${relative(current.at)}. Its costs use this key’s prices.`;
  // The hover sits on each piece of text: the console's translation layer wants a titled element to hold text only.
  return <small className="pd-block pd-account-key">
    <KeyRound size={11} aria-hidden="true" />
    {current ? <><b className="mono" title={title}>{keyName(current)}</b><span className="pd-muted" title={title}>{` · ${current.source === 'auto' ? 'matched automatically' : 'set by you'}`}</span></> : <span className="pd-muted" title={title}>Key not known yet</span>}
    <button type="button" className="pd-link" onClick={() => { setChoice(manual); setEditing(true); }} aria-label={`${current ? 'Change' : 'Choose'} the key ${account.name} uses`}>{current ? 'Change' : 'Choose'}</button>
  </small>;
}
