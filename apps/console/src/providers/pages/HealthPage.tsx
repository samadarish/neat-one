import { useMemo, useState } from 'react';
import { Activity, Database, ShieldAlert, Timer } from 'lucide-react';
import type { HealthRow, HealthStatus, HealthWindow } from '@kineticrouter/portal-contract/upstreams';
import { Button, Card, EmptyState, ErrorState, LoadingState, StatCard } from '../../components/Ui';
import { Segmented } from '../components/ProviderUi';
import { Fact, FactStrip, ReadAt, ReportNotes, SourceLine, SearchField, Toolbar } from '../components/Layout';
import { HealthBadge, HealthTable, ms, pct } from '../components/HealthTable';
import { UpstreamIconById } from '../components/UpstreamIcon';
import { SectionBar } from './sections';
import { readTimeOf, useHealth } from '../lib/upstreams';
import { useQueryState } from '../lib/query-state';

const severity: Record<HealthStatus, number> = { down: 0, degraded: 1, healthy: 2, idle: 3 };
export const healthWindows = [{ id: '24h' as const, label: 'Last 24 hours' }, { id: '7d' as const, label: 'Last 7 days' }];
/** The time window is in the address, so Model health and Errors always show the same period. */
export const useHealthWindow = () => useQueryState<HealthWindow>('window', '24h', ['24h', '7d']);

/** Where Model health comes from, and when your Sub2API was read for it. */
function SourceNote({ readAt, unattributed }: { readAt: string; unattributed: { requests: number; failed: number } }) {
  return <SourceLine>Requests are grouped by the account that handled them. Provider health excludes customer errors and includes failures missing from panel logs. Your Sub2API was <ReadAt at={readAt} />.
    {unattributed.requests + unattributed.failed > 0 && ` ${(unattributed.requests + unattributed.failed).toLocaleString('en-US')} requests went through accounts that match no provider here.`}</SourceLine>;
}

/** Every model in every provider group: is it working, how fast, and does caching work. */
export function HealthSection() {
  const [span, setSpan] = useHealthWindow();
  const [provider, setProvider] = useQueryState<string>('provider', 'all');
  const [search, setSearch] = useState('');
  const [showIdle, setShowIdle] = useState(false);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [order, setOrder] = useState<'problems' | 'model'>('problems');
  const health = useHealth(span);
  const report = health.data;
  const bar = <SectionBar view="health"><Segmented label="Time window" value={span} onChange={setSpan} options={healthWindows} /></SectionBar>;

  const rows = useMemo(() => {
    if (!report) return [];
    const term = search.trim().toLowerCase();
    const list = report.rows.filter(row => (provider === 'all' || row.upstreamId === provider) && (onlyProblems ? row.status === 'down' || row.status === 'degraded' : showIdle || row.status !== 'idle')
      && (!term || row.model.toLowerCase().includes(term)));
    return order === 'model'
      ? [...list].sort((left, right) => left.model.localeCompare(right.model) || severity[left.status] - severity[right.status] || (left.ttft?.p50 ?? Infinity) - (right.ttft?.p50 ?? Infinity))
      : list;
  }, [report, provider, search, showIdle, onlyProblems, order]);

  if (health.isLoading) return <>{bar}<LoadingState shape="table" /></>;
  if (health.isError || !report) return <>{bar}<ErrorState error={health.error} retry={() => void health.refetch()} /></>;
  const { totals } = report;
  const problems = totals.statuses.down + totals.statuses.degraded;

  return <>
    {bar}
    <ReportNotes report={report} />
    <div className="stats-grid">
      <StatCard label="Success rate" value={pct(totals.successPct)} helper={`${totals.failed.toLocaleString('en-US')} failed of ${(totals.requests + totals.failed).toLocaleString('en-US')} requests${totals.retried ? `, plus ${totals.retried.toLocaleString('en-US')} retried on another account` : ''}`} icon={<Activity size={18} />} />
      <StatCard label="First token (p50)" value={ms(totals.ttftP50)} helper="Streamed requests, all providers" icon={<Timer size={18} />} />
      <StatCard label="Cache hit" value={pct(totals.cacheHitPct)} helper="Share of prompt tokens read from cache" icon={<Database size={18} />} />
      <StatCard label="Problems" value={String(problems)} helper={problems ? `${totals.statuses.down} down · ${totals.statuses.degraded} degraded` : totals.requests + totals.failed ? 'No degraded or down models' : 'No traffic'} icon={<ShieldAlert size={18} />} />
    </div>

    <Card className="table-card">
      <div className="pd-health-providers" role="group" aria-label="Show one provider">
        <button type="button" className={`pd-health-provider${provider === 'all' ? ' active' : ''}`} aria-pressed={provider === 'all'} onClick={() => setProvider('all')}>All providers</button>
        {report.providers.map(item => <button key={item.upstreamId} type="button" className={`pd-health-provider${provider === item.upstreamId ? ' active' : ''}`} aria-pressed={provider === item.upstreamId} onClick={() => setProvider(provider === item.upstreamId ? 'all' : item.upstreamId)}>
          <UpstreamIconById id={item.upstreamId} name={item.upstreamName} size={16} />
          <strong>{item.upstreamName}</strong>
          <HealthBadge status={item.status} />
          <span className="mono pd-muted">{pct(item.successPct)} · {ms(item.ttftP50)}</span>
        </button>)}
      </div>
      <Toolbar>
        <SearchField label="Search models" value={search} onChange={setSearch} count={rows.length} />
        <Segmented label="Order" value={order} onChange={setOrder} options={[{ id: 'problems', label: 'Problems first' }, { id: 'model', label: 'Compare by model' }]} />
        <label className="pd-check"><input type="checkbox" checked={onlyProblems} onChange={event => setOnlyProblems(event.target.checked)} /> Down or degraded only</label>
        <label className="pd-check"><input type="checkbox" disabled={onlyProblems} checked={!onlyProblems && showIdle} onChange={event => setShowIdle(event.target.checked)} /> Include idle ({totals.statuses.idle})</label>
      </Toolbar>
      {rows.length ? <HealthTable rows={rows} /> : <EmptyState title={onlyProblems ? 'No matching problems' : 'No matching models'}
        description={onlyProblems ? 'No down or degraded models match this selection.' : 'Check the search, provider and idle models.'}
        action={report.rows.length > 0 && <Button variant="secondary" onClick={() => { setSearch(''); setProvider('all'); setShowIdle(true); setOnlyProblems(false); }}>Show all models</Button>} />}
    </Card>
    <SourceNote readAt={readTimeOf(report)} unattributed={report.unattributed} />
  </>;
}

/** The same, for one provider: its groups, each with its models. */
export function ProviderHealthTab({ upstreamId }: { upstreamId: string }) {
  const [span, setSpan] = useHealthWindow();
  const [showIdle, setShowIdle] = useState(false);
  const health = useHealth(span);
  if (health.isLoading) return <LoadingState shape="table" />;
  if (health.isError || !health.data) return <ErrorState error={health.error} retry={() => void health.refetch()} />;
  const report = health.data;
  const all = report.rows.filter(row => row.upstreamId === upstreamId);
  const summary = report.providers.find(item => item.upstreamId === upstreamId);
  const idle = all.filter(row => row.status === 'idle').length;
  const rows: HealthRow[] = all.filter(row => showIdle || row.status !== 'idle')
    .sort((left, right) => (left.group === null ? 1 : 0) - (right.group === null ? 1 : 0) || (left.group ?? '').localeCompare(right.group ?? '') || severity[left.status] - severity[right.status] || right.requests - left.requests);

  return <div className="pd-stack">
    <ReportNotes report={report} />
    <FactStrip>
      <Fact label="Models with traffic" value={<span className="mono">{all.length - idle}</span>} helper={summary ? `${summary.statuses.down} down · ${summary.statuses.degraded} degraded · ${summary.statuses.healthy} healthy` : 'None of your accounts use this provider'} />
      <Fact label="Success rate" value={<span className="mono">{pct(summary?.successPct)}</span>} helper={summary ? `${summary.failed.toLocaleString('en-US')} failed of ${(summary.requests + summary.failed).toLocaleString('en-US')}` : '—'} />
      <Fact label="First token (p50)" value={<span className="mono">{ms(summary?.ttftP50)}</span>} helper="Streamed requests" />
      <Fact label="Cache hit" value={<span className="mono">{pct(summary?.cacheHitPct)}</span>} helper="Share of prompt tokens read from cache" />
    </FactStrip>
    <Card className="table-card">
      <Toolbar>
        <Segmented label="Time window" value={span} onChange={setSpan} options={healthWindows} />
        <label className="pd-check"><input type="checkbox" checked={showIdle} onChange={event => setShowIdle(event.target.checked)} /> Show models with no traffic ({idle})</label>
      </Toolbar>
      {rows.length ? <HealthTable rows={rows} showProvider={false} byGroup /> : <EmptyState title="No traffic" description="None of your Sub2API accounts sent requests to this provider in this window." />}
    </Card>
    <SourceNote readAt={readTimeOf(report)} unattributed={{ requests: 0, failed: 0 }} />
  </div>;
}
