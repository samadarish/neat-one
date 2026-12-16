import { useMemo, useState } from 'react';
import { BellRing, ChevronRight, EyeOff, FileWarning, RotateCcw, ShieldAlert, Users } from 'lucide-react';
import type { ErrorCause, ErrorIssue, ErrorLogState } from '@kineticrouter/portal-contract/upstreams';
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState, StatCard } from '../../components/Ui';
import { Segmented } from '../components/ProviderUi';
import { UpstreamIconById } from '../components/UpstreamIcon';
import { ReadAt, ReportNotes, SourceLine, SearchField, Toolbar } from '../components/Layout';
import { SectionBar } from './sections';
import { healthWindows, useHealthWindow } from './HealthPage';
import { useQueryState } from '../lib/query-state';
import { readTimeOf, useErrors, useUpstreamsMeta } from '../lib/upstreams';
import { dateTime, relative } from '../lib/format';

const causeMeta: Record<ErrorCause, { label: string; tone: 'danger' | 'warning' | 'info' | 'neutral'; hint: string }> = {
  provider: { label: 'Provider', tone: 'danger', hint: 'The provider itself: balance, capacity, key, rate limits, its servers' },
  vendor: { label: 'Vendor', tone: 'warning', hint: 'The model vendor behind the provider (Anthropic, OpenAI, Google…), passed on' },
  network: { label: 'Network', tone: 'info', hint: 'Between you and the provider: timeouts, CDN errors, connections' },
  customer: { label: 'Customer', tone: 'neutral', hint: 'Caused by the request itself; not the provider’s fault' },
};
const logText: Record<ErrorLogState['state'], string> = { read: 'Error log read', empty: 'No error log', unsupported: 'Has no error log', unreadable: 'Can’t read now' };

/** 24 hours as tiny bars, one per hour, so a burst or a steady trickle shows at a glance. */
function Hourly({ counts }: { counts: number[] }) {
  const max = Math.max(1, ...counts);
  return <span className="pd-err-hourly" title="Last 24 hours, one bar per hour" aria-hidden="true">
    {counts.map((count, index) => <i key={index} style={{ height: count ? `${Math.max(18, count / max * 100)}%` : undefined }} className={count ? 'on' : ''} />)}
  </span>;
}

function IssueRow({ issue, showProvider, upstreamName }: { issue: ErrorIssue; showProvider: boolean; upstreamName: string }) {
  const [open, setOpen] = useState(false);
  const cause = causeMeta[issue.cause];
  const retried = issue.retried ?? 0;
  return <div className={`pd-err-issue${open ? ' open' : ''}${issue.ongoing ? ' ongoing' : ''}${issue.cause === 'customer' ? ' quiet' : ''}`}>
    <button className="pd-err-summary" onClick={() => setOpen(value => !value)} aria-expanded={open}>
      <ChevronRight className="pd-chevron" size={15} />
      <span className="pd-err-main">
        <span className="pd-err-title">
          <Badge tone={cause.tone}>{cause.label}</Badge>
          <strong>{issue.title}</strong>
          {issue.ongoing && <span className="pd-err-live"><i />Happening now</span>}
          {issue.urgent && <Badge tone="danger"><BellRing size={11} /> Needs action</Badge>}
          {issue.own === 0 && issue.panel > 0 && <Badge><EyeOff size={11} /> Provider log only</Badge>}
        </span>
        <span className="pd-err-where">
          {showProvider && <><UpstreamIconById id={issue.upstreamId} name={issue.upstreamName} size={14} /> {issue.upstreamName}</>}
          {issue.groups.length > 0 && <span className="pd-muted">{showProvider ? ' · ' : ''}{issue.groups.join(', ')}</span>}
          <span className="pd-muted">{showProvider || issue.groups.length > 0 ? ' · ' : ''}{issue.models.slice(0, 3).join(', ')}{issue.models.length > 3 ? ` +${issue.models.length - 3}` : ''}</span>
        </span>
        <code className="pd-err-message" title={issue.message}>{issue.statuses.join('/')} · {issue.message}</code>
      </span>
      <span className="pd-err-counts">
        <span title="Requests that failed for your customers, seen by your Sub2API"><Users size={12} /> <b>{issue.own.toLocaleString('en-US')}</b> yours</span>
        <span title={`Recorded in ${upstreamName}’s own error log`}><FileWarning size={12} /> <b>{issue.panel.toLocaleString('en-US')}</b> in their log</span>
        {retried > 0 && <span title={`Failed at ${upstreamName}, then retried by your Sub2API on another account`}><RotateCcw size={12} /> <b>{retried.toLocaleString('en-US')}</b> retried</span>}
      </span>
      <span className="pd-err-when"><span>Last {relative(issue.lastAt)}</span><small className="pd-muted">First {relative(issue.firstAt)}</small></span>
      <Hourly counts={issue.hourly} />
    </button>
    {open && <div className="pd-err-detail">
      <p className="pd-err-action"><ShieldAlert size={14} /> {issue.action}{issue.own === 0 && issue.panel > 0 ? ` Only ${upstreamName} logged these errors. No matching customer failures were recorded.` : ''}</p>
      <div className="data-table-wrap"><table className="data-table pd-err-table">
        <thead><tr><th>When</th><th>Seen in</th><th>Group</th><th>Model</th><th>Status</th><th>Message</th></tr></thead>
        <tbody>{issue.recent.map((item, index) => <tr key={index}>
          <td><span>{relative(item.at)}</span><small className="pd-muted pd-block">{dateTime(item.at)}</small></td>
          <td>{item.source === 'panel' ? <span>{upstreamName}’s log</span> : <span>{item.source === 'retried' ? 'Your Sub2API, retried' : 'Your Sub2API'}{item.account && <small className="pd-muted pd-block mono">{item.account}</small>}</span>}</td>
          <td>{item.group ? <span className="pd-group">{item.group}</span> : <span className="pd-muted">—</span>}</td>
          <td className="mono">{item.model}</td>
          <td className="mono">{item.status || '—'}</td>
          <td className="pd-err-cell"><span>{item.message}</span>{item.body && <code className="pd-block pd-err-body">{item.body}</code>}</td>
        </tr>)}</tbody>
      </table></div>
      {issue.own + issue.panel + retried > issue.recent.length && <p className="pd-hint">The latest {issue.recent.length} of {(issue.own + issue.panel + retried).toLocaleString('en-US')}.</p>}
    </div>}
  </div>;
}

/**
 * Every failure on your providers, from your Sub2API and from the providers'
 * own error logs, grouped into issues, so their panels never need opening.
 * Pass `upstreamId` for one provider's errors.
 */
export function ErrorsSection({ upstreamId }: { upstreamId?: string }) {
  const [span, setSpan] = useHealthWindow();
  const [urgentOnly, setUrgentOnly] = useState(false);
  const [cause, setCause] = useState<ErrorCause | 'all'>('all');
  const [chosen, setProvider] = useQueryState<string>('provider', 'all');
  const provider = upstreamId ?? chosen;
  const [search, setSearch] = useState('');
  const errors = useErrors(span);
  // With background work on, syncs (and so the providers' error logs) come every 30 minutes by themselves.
  const background = useUpstreamsMeta().data?.background === true;
  const report = errors.data;
  const scoped = useMemo(() => (report?.issues ?? []).filter(issue => provider === 'all' || issue.upstreamId === provider), [report, provider]);
  const issues = useMemo(() => {
    const term = search.trim().toLowerCase();
    return scoped.filter(issue => (!urgentOnly || issue.urgent) && (cause === 'all' || issue.cause === cause) && (!term || `${issue.message} ${issue.models.join(' ')} ${issue.title} ${issue.statuses.join(' ')} ${issue.upstreamName}`.toLowerCase().includes(term)));
  }, [scoped, cause, search, urgentOnly]);

  // On the Health tab the window sits in the section bar, beside the Model health / Errors switch; on a provider page it sits in the toolbar.
  const windowSwitch = <Segmented label="Time window" value={span} onChange={setSpan} options={healthWindows} />;
  const bar = upstreamId ? null : <SectionBar view="errors">{windowSwitch}</SectionBar>;
  if (errors.isLoading) return <>{bar}<LoadingState shape="table" /></>;
  if (errors.isError || !report) return <>{bar}<ErrorState error={errors.error} retry={() => void errors.refetch()} /></>;
  const counts = (key: ErrorCause) => scoped.filter(issue => issue.cause === key).reduce((sum, issue) => sum + Math.max(issue.own, issue.panel), 0);
  const urgent = scoped.filter(issue => issue.urgent);
  const affected = new Set(urgent.map(issue => issue.upstreamId)).size;
  const hidden = scoped.filter(issue => issue.own === 0).reduce((sum, issue) => sum + issue.panel, 0);
  const yours = scoped.filter(issue => issue.cause !== 'customer').reduce((sum, issue) => sum + issue.own, 0);
  const logs = report.logs.filter(log => provider === 'all' || log.upstreamId === provider);
  const nameOf = (id: string) => report.logs.find(log => log.upstreamId === id)?.upstreamName ?? 'the provider';

  return <div className="pd-stack">
    {bar}
    <ReportNotes report={report} />
    <div className="stats-grid">
      <StatCard label="Needs action" value={String(urgent.length)} helper={urgent.length ? `${affected} provider${affected === 1 ? '' : 's'} affected` : 'No urgent issues'} icon={<BellRing size={18} />} />
      <StatCard label="Failed for your customers" value={yours.toLocaleString('en-US')} helper="Provider, vendor and network failures your Sub2API saw" icon={<Users size={18} />} />
      <StatCard label="Provider log only" value={hidden.toLocaleString('en-US')} helper="Errors without a matching customer failure" icon={<EyeOff size={18} />} />
      <StatCard label="Happening now" value={String(scoped.filter(issue => issue.ongoing && issue.cause !== 'customer').length)} helper="Issues seen in the last 15 minutes" icon={<ShieldAlert size={18} />} />
    </div>

    <Card className="table-card">
      <Toolbar>
        {upstreamId && windowSwitch}
        <Segmented label="Cause" value={cause} onChange={setCause} options={[
          { id: 'all', label: 'All' },
          ...(['provider', 'vendor', 'network', 'customer'] as ErrorCause[]).map(key => ({ id: key, label: `${causeMeta[key].label} ${counts(key).toLocaleString('en-US')}`, title: causeMeta[key].hint })),
        ]} />
        {!upstreamId && <select className="compact-select" value={provider} onChange={event => setProvider(event.target.value)} aria-label="Provider">
          <option value="all">All providers</option>
          {report.logs.map(log => <option key={log.upstreamId} value={log.upstreamId}>{log.upstreamName}</option>)}
        </select>}
        <label className="pd-check"><input type="checkbox" checked={urgentOnly} onChange={event => setUrgentOnly(event.target.checked)} /> Needs action only</label>
        <SearchField label="Search errors" placeholder="Model, provider, status or message" value={search} onChange={setSearch} count={issues.length} />
      </Toolbar>
      {issues.length
        ? <div className="pd-err-list">{issues.map(issue => <IssueRow key={issue.id} issue={issue} showProvider={!upstreamId} upstreamName={nameOf(issue.upstreamId)} />)}</div>
        : (urgentOnly || cause !== 'all' || search.trim() || (!upstreamId && chosen !== 'all'))
          ? <EmptyState title="No matching errors" description="No issues match these filters in this time window." action={<Button variant="secondary" onClick={() => { setCause('all'); setUrgentOnly(false); setSearch(''); if (!upstreamId) setProvider('all'); }}>Clear filters</Button>} />
          : <EmptyState title="No errors" description="No failures recorded in this time window." />}
    </Card>

    <Card className="pd-err-logs">
      <h3>Provider logs</h3>
      <p className="pd-muted">A sync can include failed attempts that never reached customers.</p>
      <ul>{logs.map(log => <li key={log.upstreamId}>
        <UpstreamIconById id={log.upstreamId} name={log.upstreamName} size={16} />
        <strong>{log.upstreamName}</strong>
        <Badge tone={log.state === 'read' ? 'success' : log.state === 'unreadable' ? 'danger' : 'neutral'}>{logText[log.state]}</Badge>
        <span className="pd-muted">{log.note}{log.state === 'read' ? ` ${log.count.toLocaleString('en-US')} in this window.` : ''}</span>
      </li>)}</ul>
      {report.unattributed > 0 && <p className="pd-hint">{report.unattributed.toLocaleString('en-US')} failures went through accounts that match no provider here.</p>}
    </Card>
    <SourceLine>Customer failures: Sub2API, <ReadAt at={readTimeOf(report)} />. Provider logs update on sync{background ? ', every 30 minutes' : ''}.</SourceLine>
  </div>;
}
