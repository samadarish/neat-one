import { Fragment, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronRight, LoaderCircle, RefreshCw, RotateCcw, Search, Server, Undo2, Wrench, X } from 'lucide-react';
import type { AppliedChange, ChangeKind } from '@kineticrouter/portal-contract/upstreams';
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { ProviderGroupName, SourceLine, Toolbar } from '../components/Layout';
import { ChangeSteps } from '../components/ChangeSteps';
import { ChangeResult, CheckAgainButton, type FollowUp } from '../components/ChangeRun';
import { FollowUpModal } from '../components/UndoModal';
import { UpstreamIconById } from '../components/UpstreamIcon';
import type { Notify } from '../components/Toast';
import { SectionBar } from './sections';
import { actionsOf, cleanedUp, outcomeText } from '../lib/changes';
import { useChangeLog, useDashboardMode, useUpstreams, writeKindOf } from '../lib/upstreams';
import { useQueryState } from '../lib/query-state';
import { dateTime, relative } from '../lib/format';

const kinds: Array<{ id: ChangeKind; label: string }> = [
  { id: 'setup', label: 'Set-ups' },
  { id: 'model_routing', label: 'Who serves a model' },
  { id: 'accounts_route', label: 'Address switches' },
  { id: 'remove_accounts', label: 'Deleted accounts' },
  { id: 'price_test', label: 'Price tests' },
  { id: 'speed_test', label: 'Speed tests' },
];
export const kindLabel: Record<ChangeKind, string> = { setup: 'Set-up', model_routing: 'Who serves a model', accounts_route: 'Address switch', remove_accounts: 'Accounts deleted', price_test: 'Price test', speed_test: 'Speed test' };

/** Where a change stands, as a badge (13.5). */
export function StateBadge({ change }: { change: AppliedChange }) {
  switch (change.state) {
    case 'applying': return <Badge tone="info"><LoaderCircle className="spin" size={11} /> Applying</Badge>;
    case 'applied': return <Badge tone="success">Applied</Badge>;
    case 'failed': return <Badge>Nothing changed</Badge>;
    case 'stopped': return <Badge tone="danger">Stopped</Badge>;
    case 'unknown': return <Badge tone="warning">Needs a check</Badge>;
    case 'undoing': return <Badge tone="info"><LoaderCircle className="spin" size={11} /> Undoing</Badge>;
    case 'undone': return <span title={change.undoneAt ? `${cleanedUp(change) ? 'Cleaned up' : 'Undone'} ${dateTime(change.undoneAt)}` : undefined}><Badge>{cleanedUp(change) ? 'Cleaned up' : 'Undone'} {relative(change.undoneAt)}</Badge></span>;
    case 'undo_stopped': return <Badge tone="danger">Undo stopped</Badge>;
    case 'final': return <Badge>Paid</Badge>;
  }
}

/** A change whose row opens on what happened and what can be done, rather than on its requests alone. */
const unfinished = (change: AppliedChange) => ['failed', 'stopped', 'unknown', 'undo_stopped'].includes(change.state) || (change.state === 'final' && Boolean(change.leftover?.length));

/**
 * Everything the dashboard changed on your Sub2API or on a provider's panel,
 * newest first: each request it sent and how far it got, and the next step
 * its state offers (Undo, Try again, Retry or clean up, Check, Retry undo,
 * Clean up a leftover key). `?provider=` keeps one provider's changes;
 * `?change=` opens one.
 */
/** How many changes the log shows at first, and how many more each press adds (12 Dec 2026: hundreds of price tests made it slow to open). */
export const LOG_PAGE = 50;

export function ChangeLogSection({ onNotice }: { onNotice: Notify }) {
  const log = useChangeLog();
  const upstreams = useUpstreams();
  const { live, writesOff, offFor } = useDashboardMode();
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<ChangeKind | 'all'>('all');
  const [only, setOnly] = useState(false);
  const [provider, setProvider] = useQueryState('provider', '');
  const [focus] = useQueryState('change', '');
  const [open, setOpen] = useState<Set<string>>(() => new Set(focus ? [focus] : []));
  const [followUp, setFollowUp] = useState<FollowUp>();
  const [limit, setLimit] = useState(LOG_PAGE);
  const all = useMemo(() => log.data ?? [], [log.data]);
  const loaded = Boolean(log.data);
  // A link to one change (Needs attention, "Undo … first") opens it and brings it into view.
  useEffect(() => {
    if (!focus || !loaded) return;
    setOpen(current => new Set([...current, focus]));
    requestAnimationFrame(() => document.getElementById(`change-${focus}`)?.scrollIntoView?.({ block: 'center' }));
  }, [focus, loaded]);
  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return all.filter(change => (kind === 'all' || change.kind === kind) && (!only || actionsOf(change).undo) && (!provider || change.upstreamIds.includes(provider))
      && (!term || `${change.title} ${change.detail} ${change.steps.map(step => `${step.where} ${step.text}`).join(' ')}`.toLowerCase().includes(term)));
  }, [all, search, kind, only, provider]);
  // A new search or filter starts from the newest again.
  useEffect(() => { setLimit(LOG_PAGE); }, [search, kind, only, provider]);
  // A change linked to (?change=) is always shown, however far down it is.
  const focusAt = focus ? rows.findIndex(change => change.id === focus) : -1;
  const shownRows = rows.slice(0, Math.max(limit, focusAt + 1));
  if (log.isLoading) return <><SectionBar view="log" /><LoadingState shape="table" /></>;
  if (log.isError) return <><SectionBar view="log" /><ErrorState error={log.error} retry={() => void log.refetch()} /></>;
  const undoable = all.filter(change => actionsOf(change).undo).length;
  const toggle = (id: string) => setOpen(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const expand = (id: string) => setOpen(current => new Set([...current, id]));
  const places = (change: AppliedChange) => [...new Map(change.steps.map(step => [step.where, step])).values()];
  const platformsOf = (change: AppliedChange) => change.upstreamIds.map(id => upstreams.data?.find(upstream => upstream.id === id)?.platform);
  const providerName = provider ? upstreams.data?.find(upstream => upstream.id === provider)?.name ?? provider : '';

  /** The right column: the next step this change's state offers. */
  const next = (change: AppliedChange) => {
    const actions = actionsOf(change);
    const undoOff = offFor();
    const sendOff = offFor(writeKindOf(change.kind), platformsOf(change));
    if (actions.undo) return <Button variant="secondary" className="pd-button-sm" onClick={() => setFollowUp({ mode: 'undo', change })} disabled={Boolean(undoOff)} title={undoOff}><Undo2 size={13} /> Undo</Button>;
    if (actions.tryAgain) return <Button variant="secondary" className="pd-button-sm" onClick={() => setFollowUp({ mode: 'try_again', change })} disabled={Boolean(sendOff)} title={sendOff}><RotateCcw size={13} /> Try again</Button>;
    // An undo that stopped part-way offers Retry undo here; its Check again is in the opened row.
    if (actions.retryUndo) return <Button variant="secondary" className="pd-button-sm" onClick={() => setFollowUp({ mode: 'undo', change })} disabled={Boolean(undoOff)} title={undoOff}><Undo2 size={13} /> Retry undo</Button>;
    if (actions.check) return <span className="pd-log-check"><CheckAgainButton change={change} label="Check" onChecked={checked => { expand(change.id); onNotice(`${checked.title}: ${outcomeText(checked)}`); }} /></span>;
    if (actions.retry || (actions.cleanUp && change.state === 'stopped')) return <Button variant="secondary" className="pd-button-sm" onClick={() => expand(change.id)}><RefreshCw size={13} /> Retry or clean up</Button>;
    if (actions.cleanUp) return <Button variant="secondary" className="pd-button-sm" onClick={() => setFollowUp({ mode: 'undo', change })} disabled={Boolean(undoOff)} title={undoOff}><Wrench size={13} /> Clean up</Button>;
    return <span className="pd-muted pd-log-why" title={change.undo.reason ?? undefined}>{change.state === 'undone' ? '—' : change.state === 'applying' || change.state === 'undoing' ? 'Running' : change.kind === 'price_test' || change.kind === 'speed_test' ? 'Cannot be undone' : 'Not yet'}</span>;
  };

  return <>
    <SectionBar view="log" />
    <Card className="table-card">
      <Toolbar end={<span className="pd-muted pd-toolbar-note">{rows.length === all.length ? `${all.length} change${all.length === 1 ? '' : 's'}` : `${rows.length} of ${all.length} changes`}</span>}>
        <label className="search-field pd-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search changes, accounts or providers" aria-label="Search changes" /></label>
        <select className="compact-select" value={kind} onChange={event => setKind(event.target.value as ChangeKind | 'all')} aria-label="Kind of change">
          <option value="all">Every kind</option>{kinds.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <label className="pd-check"><input type="checkbox" checked={only} onChange={event => setOnly(event.target.checked)} /> Only ones that can be undone ({undoable})</label>
        {provider && <span className="pd-filter-chip">Only <ProviderGroupName upstreamId={provider} upstreamName={providerName} size={13} /><button type="button" onClick={() => setProvider('')} aria-label="Show every provider"><X size={12} /></button></span>}
      </Toolbar>
      {!all.length ? <EmptyState title="Nothing changed yet" description="When you set a provider up, choose who serves a model, switch an account’s address or run a price test, it is listed here with the requests it sent." />
      : !rows.length ? <EmptyState title="No changes match" description="Change the search or the filters." />
      : <div className="data-table-wrap"><table className="data-table pd-log-table">
        <thead><tr><th aria-label="Show the requests" /><th>When</th><th>Change</th><th>Where</th><th className="align-right">Requests</th><th>State</th><th className="align-right">Next step</th></tr></thead>
        <tbody>{shownRows.map(change => {
          const expanded = open.has(change.id);
          return <Fragment key={change.id}>
            <tr id={`change-${change.id}`} className={`pd-clickable${change.state === 'undone' || change.state === 'failed' ? ' pd-log-undone' : ''}${change.id === focus ? ' pd-log-focus' : ''}`} onClick={() => toggle(change.id)} aria-expanded={expanded}>
              <td className="pd-log-chevron"><ChevronRight size={15} className={expanded ? 'pd-turn' : ''} /></td>
              <td title={dateTime(change.at)}>{relative(change.at)}<small className="pd-muted pd-block">{dateTime(change.at)}</small></td>
              <td><strong>{change.title}</strong><small className="pd-muted pd-block">{kindLabel[change.kind]} · {change.detail}{change.adminName ? ` · by ${change.adminName}` : ''}</small></td>
              <td><span className="pd-log-places">{places(change).map(step => <span key={step.where} className={`pd-step-where ${step.on}`}>{step.on === 'provider' && step.upstreamId ? <UpstreamIconById id={step.upstreamId} name={step.where} size={13} /> : <Server size={12} />}{step.where}</span>)}</span></td>
              <td className="align-right mono">{change.steps.length}</td>
              <td><StateBadge change={change} /></td>
              <td className="align-right" onClick={event => event.stopPropagation()}>{next(change)}</td>
            </tr>
            {expanded && <tr className="pd-log-detail"><td /><td colSpan={6}>
              {unfinished(change)
                ? <ChangeResult change={change} onChange={() => void log.refetch()} onFollowUp={setFollowUp} />
                : <>
                  <ChangeSteps steps={change.steps} />
                  {change.undoRun && change.undoRun.length > 0 && <><p className="pd-hint">{cleanedUp(change) ? 'The clean-up:' : 'The undo:'}</p><ChangeSteps steps={change.undoRun} /></>}
                </>}
              {change.spend?.state === 'pending' && <p className="pd-hint">Charge not known yet. {change.spend.why}</p>}
              {change.billed?.map(item => <p key={`${item.group}/${item.model}`} className="pd-plan-warning"><AlertTriangle size={14} /><span><span className="mono">{item.model}</span> in {item.group}: {item.note}</span></p>)}
              {change.undo.reason && !actionsOf(change).undo && change.state !== 'undone' && <p className="pd-hint">{change.undo.reason}</p>}
            </td></tr>}
          </Fragment>;
        })}</tbody>
      </table></div>}
      {shownRows.length < rows.length && <div className="pd-more">
        <span className="pd-muted">Showing the newest {shownRows.length} of {rows.length}</span>
        <Button variant="secondary" className="pd-button-sm" onClick={() => setLimit(shownRows.length + LOG_PAGE)}>Show {Math.min(LOG_PAGE, rows.length - shownRows.length)} more</Button>
      </div>}
    </Card>
    <SourceLine>Each request is sent in this order and recorded. Only changes made from this dashboard are listed. Reading prices, balances and logs changes nothing, so syncs are not here. {live ? writesOff ?? '' : 'In this demo no request is sent; the real dashboard sends each one and keeps this log in its database.'}</SourceLine>
    <FollowUpModal followUp={followUp} onClose={() => setFollowUp(undefined)} onNotice={onNotice} />
  </>;
}
