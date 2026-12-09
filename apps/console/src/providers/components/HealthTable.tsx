import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, MinusCircle, XCircle } from 'lucide-react';
import { healthBuckets, type ErrorKind, type HealthBucket, type HealthReason, type HealthRow, type HealthStatus } from '@kineticrouter/portal-contract/upstreams';
import { UpstreamIconById } from './UpstreamIcon';
import { ISSUES } from '@kineticrouter/upstream-client';
import { relative, usd } from '../lib/format';

export const pct = (value: number | null | undefined) => value === null || value === undefined ? '—' : `${value.toFixed(1)}%`;
export const ms = (value: number | null | undefined) => value === null || value === undefined ? '—' : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;

const statusMeta: Record<HealthStatus, { label: string; tone: string; icon: typeof CheckCircle2 }> = {
  healthy: { label: 'Healthy', tone: 'success', icon: CheckCircle2 },
  degraded: { label: 'Degraded', tone: 'warning', icon: AlertTriangle },
  down: { label: 'Down', tone: 'danger', icon: XCircle },
  idle: { label: 'No traffic', tone: 'neutral', icon: MinusCircle },
};

/** Status always shows an icon and a word, never colour alone. */
export function HealthBadge({ status }: { status: HealthStatus }) {
  const meta = statusMeta[status];
  const Icon = meta.icon;
  return <span className={`badge badge-${meta.tone} pd-health-badge`}><Icon size={12} /> {meta.label}</span>;
}

const kindText: Record<ErrorKind, string> = { rate_limit: 'rate limits (429)', server: 'server errors (5xx)', timeout: 'timeouts', auth: 'key rejected (401/403)', client: 'customer mistakes', other: 'other errors' };

/** The busy hours in the viewer's own time zone. */
function localHours(fromHourUtc: number, toHourUtc: number): string {
  const at = (hour: number) => { const date = new Date(); date.setUTCHours(hour, 0, 0, 0); return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
  return `${at(fromHourUtc)}–${at(toHourUtc)}`;
}

export function reasonText(reason: HealthReason): string {
  switch (reason.kind) {
    case 'failing': return `Every request has failed since ${relative(reason.since)}.`;
    case 'low_success': return `Only ${pct(reason.successPct)} of requests succeed${reason.topKind ? `, mostly ${kindText[reason.topKind]}` : ''}.`;
    case 'errors': return `${pct(reason.failPct)} of requests fail${reason.topKind ? `, mostly ${kindText[reason.topKind]}` : ''}.`;
    case 'rate_limited': return `${pct(reason.pct)} of requests are rate-limited (429)${reason.peak ? `, ${reason.peak.share}% of them between ${localHours(reason.peak.fromHourUtc, reason.peak.toHourUtc)} your time` : ''}.`;
    case 'slow_ttft': return `First token takes ${ms(reason.ttftMs)}, ${reason.ratio}× ${reason.best.upstreamName}${reason.best.group ? ` · ${reason.best.group}` : ''} (${ms(reason.best.ttftMs)}) for the same model.`;
    case 'cache': return `Cache hit ${pct(reason.hitPct)} against ${pct(reason.peerPct)} at other providers for the same model: caching looks broken here${reason.lossUsd ? `, costing about ${usd(reason.lossUsd)} more in this period` : ''}.`;
  }
}

// ---------------------------------------------------------------- Uptime marks

type MarkState = 'ok' | 'some' | 'many' | 'all' | 'none';
const markText: Record<MarkState, string> = { ok: 'No failures', some: 'Some requests failed', many: 'Many requests failed', all: 'Every request failed', none: 'No requests' };

/** One period: no failures, a few, a quarter or more, all of them, or no requests at all. */
function markState(bucket: HealthBucket): MarkState {
  const attempts = bucket.requests + bucket.failed;
  if (!attempts) return 'none';
  if (!bucket.failed) return 'ok';
  if (!bucket.requests) return 'all';
  return bucket.failed / attempts >= 0.25 ? 'many' : 'some';
}

/** Success over the run: green from 99%, amber from 95%, red below. */
const pctTone = (value: number | null) => value === null ? 'none' : value >= 99 ? 'ok' : value >= 95 ? 'some' : 'all';

function periodLabel(at: string, bucketMs: number): string {
  const start = new Date(at), end = new Date(start.getTime() + bucketMs);
  if (bucketMs >= 86_400_000) return `${start.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} → ${end.toLocaleDateString([], { weekday: 'short' })} ${end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const time = (date: Date) => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `${start.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}, ${time(start)}–${time(end)}`;
}

const strips = [
  { key: 'live', label: 'Live', hint: 'Last 2 hours, 10 minutes per mark' },
  { key: 'day', label: '24h', hint: 'Last 24 hours, 2 hours per mark' },
  { key: 'week', label: '7d', hint: 'Last 7 days, one day per dot' },
] as const;

/**
 * Three short runs, like a status widget: the last 2 hours, the last day and
 * the last week, each with its success rate. Hover a mark for its numbers.
 */
export function UptimeCell({ uptime }: { uptime: NonNullable<HealthRow['uptime']> }) {
  const [hover, setHover] = useState<{ strip: typeof strips[number]['key']; index: number } | null>(null);
  return <div className="pd-up" onMouseLeave={() => setHover(null)}>
    {strips.map(meta => {
      const run = uptime[meta.key];
      const buckets = healthBuckets(run);
      const active = hover?.strip === meta.key ? buckets[hover.index] : undefined;
      const state = active ? markState(active) : null;
      return <div key={meta.key} className="pd-up-line">
        <span className="pd-up-label" title={meta.hint}>{meta.label}</span>
        <span className={`pd-up-marks pd-up-${meta.key}`} aria-label={`${meta.hint}: ${pct(run.successPct)} succeeded`} role="img">
          {buckets.map((bucket, index) => <i key={bucket.at} className={`pd-up-mark pd-mark-${markState(bucket)}${hover?.strip === meta.key && hover.index === index ? ' hover' : ''}`} onMouseEnter={() => setHover({ strip: meta.key, index })} />)}
          {active && state && <span className="pd-up-card" role="tooltip" style={{ left: `${(hover!.index + 0.5) / buckets.length * 100}%` }}>
            <strong>{periodLabel(active.at, run.bucketMs)}</strong>
            <span className="pd-up-state"><i className={`pd-up-dot pd-mark-${state}`} />{markText[state]}</span>
            {state !== 'none' && <span>{active.requests.toLocaleString('en-US')} ok · {active.failed.toLocaleString('en-US')} failed</span>}
            {active.ttftMs !== null && <span>First token {ms(active.ttftMs)}</span>}
          </span>}
        </span>
        <span className={`pd-up-pct pd-pct-${pctTone(run.successPct)}`}>{pct(run.successPct)}</span>
      </div>;
    })}
  </div>;
}

/** What the mark colours mean, once under the table. */
export function UptimeLegend() {
  return <div className="pd-up-legend">{(['ok', 'some', 'many', 'all', 'none'] as MarkState[]).map(state => <span key={state}><i className={`pd-up-dot pd-mark-${state}`} />{markText[state]}</span>)}</div>;
}

// ---------------------------------------------------------------- Table

function errorsText(row: HealthRow): string {
  return row.issues.slice(0, 2).map(issue => `${ISSUES[issue.kind].title} ×${issue.count}`).join(' · ') + (row.issues.length > 2 ? ` +${row.issues.length - 2} more` : '');
}

/**
 * One row per model in a provider group, with its uptime widget. Grouped by
 * provider group (provider page) or flat with a provider column (Health tab).
 */
export function HealthTable({ rows, showProvider = true, byGroup = false }: { rows: HealthRow[]; showProvider?: boolean; byGroup?: boolean }) {
  const columns = showProvider ? 9 : 8;
  const sections = byGroup
    ? [...new Set(rows.map(row => row.group ?? ''))].map(group => ({ group, rows: rows.filter(row => (row.group ?? '') === group) }))
    : [{ group: null as string | null, rows }];
  return <>
    <div className="data-table-wrap"><table className="data-table pd-health-table">
      <thead><tr>
        <th>Status</th>{showProvider && <th>Provider · group</th>}<th>Model</th>
        <th className="align-right">Requests</th><th className="align-right" title="Time to first token, streamed requests">TTFT p50 / p95</th>
        <th className="align-right" title="Output tokens per second after the first token">Speed</th><th className="align-right" title="Share of prompt tokens read from cache">Cache hit</th>
        <th>Errors</th><th>Uptime</th>
      </tr></thead>
      {sections.map(section => <Fragment key={section.group ?? 'all'}>
        {section.group !== null && <tbody className="pd-health-block pd-health-section"><tr><td colSpan={columns}>
          <span className="pd-group">{section.group || 'Group not chosen yet'}</span>
          <span className="pd-muted">{section.rows.filter(row => row.status !== 'idle').length} model{section.rows.filter(row => row.status !== 'idle').length === 1 ? '' : 's'} with traffic{section.rows.some(row => row.status === 'idle') ? ` · ${section.rows.filter(row => row.status === 'idle').length} without` : ''}</span>
        </td></tr></tbody>}
        {section.rows.map(row => {
          const attempts = row.requests + row.failed;
          const idle = row.status === 'idle';
          return <tbody key={`${row.upstreamId}/${row.group}/${row.model}`} className={`pd-health-block pd-health-${row.status}`}>
            <tr className="pd-health-row">
              <td><HealthBadge status={row.status} /></td>
              {showProvider && <td><Link className="pd-provider-link" to={`/admin/providers/${row.upstreamId}?tab=health`}><UpstreamIconById id={row.upstreamId} name={row.upstreamName} />{row.upstreamName}</Link><small className="pd-muted pd-block">{row.group ?? 'group not chosen'}</small></td>}
              <td><span className="mono pd-health-model">{row.model}</span>{row.accounts.length > 0 && <small className="pd-muted pd-block">via {row.accounts.join(', ')}</small>}</td>
              <td className="align-right mono">{idle ? <span className="pd-muted">—</span> : attempts.toLocaleString('en-US')}</td>
              <td className="align-right mono">{row.ttft ? <>{ms(row.ttft.p50)}<small className="pd-muted pd-block">p95 {ms(row.ttft.p95)}</small></> : '—'}</td>
              <td className="align-right mono">{row.outputTps === null ? '—' : `${Math.round(row.outputTps)} tok/s`}</td>
              <td className="align-right mono">{row.cache ? <>{pct(row.cache.hitPct)}<small className="pd-muted pd-block">writes {pct(row.cache.writePct)}</small></> : <span className="pd-muted">{idle ? '—' : 'not used'}</span>}</td>
              <td>{row.failed ? <span className="pd-health-errors">{errorsText(row)}</span> : <span className="pd-muted">{idle ? '—' : 'None'}</span>}
                {row.lastError && <small className="pd-muted pd-block" title={row.lastError.message}>Last: {row.lastError.status} {relative(row.lastError.at)}</small>}
                {row.clientErrors > 0 && <small className="pd-muted pd-block" title="Bad requests from customers, such as a prompt that is too long. Not counted against the provider.">+{row.clientErrors} customer mistakes</small>}
                {(row.retried ?? 0) > 0 && <small className="pd-muted pd-block" title="Failed at this provider, then retried by your Sub2API on another account, so your customers did not get them. Not in the success rate.">+{row.retried!.toLocaleString('en-US')} retried elsewhere</small>}
              </td>
              <td>{!row.uptime || (idle && row.uptime.week.successPct === null) ? <span className="pd-muted">{row.lastOkAt ? `Last used ${relative(row.lastOkAt)}` : 'Not used'}</span> : <UptimeCell uptime={row.uptime} />}</td>
            </tr>
            {row.reasons.length > 0 && <tr className="pd-health-reasons"><td colSpan={columns}>
              <ul>{row.reasons.map((reason, index) => <li key={index}>{reasonText(reason)}</li>)}</ul>
            </td></tr>}
          </tbody>;
        })}
      </Fragment>)}
    </table></div>
    <UptimeLegend />
  </>;
}
