import { useMemo, useState } from 'react';
import { CartesianGrid, LabelList, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { CheckCircle2, EyeOff, ScrollText, Server, TrendingDown, TrendingUp } from 'lucide-react';
import type { PriceChange, PriceComponents } from '@kineticrouter/portal-contract/upstreams';
import { Badge, EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { Segmented } from './ProviderUi';
import { usePriceHistory } from '../lib/upstreams';
import { amount, dateTime, multiplier, percent, usd } from '../lib/format';

type Component = 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'perRequest';
const COMPONENTS: Component[] = ['input', 'output', 'cacheRead', 'cacheWrite', 'perRequest'];
const LABELS: Record<Component, string> = { input: 'Input', output: 'Output', cacheRead: 'Cache read', cacheWrite: 'Cache write', perRequest: 'Per call' };
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

type Version = { from: string; until: string | null; multiplier: number | null; listed: PriceComponents | null; real: PriceComponents | null; changes: PriceChange[] };

function samePrices(left: PriceComponents | null, right: PriceComponents | null): boolean {
  if (!left || !right) return left === right;
  return COMPONENTS.every(component => left[component] === right[component]);
}

/**
 * The price as a list of versions: a new version only when the price or the
 * multiplier actually changed. Charted one point per version, so months of
 * history with two changes show as two clear jumps, not a flat line.
 */
export function PriceHistoryView({ upstreamId, group, model }: { upstreamId: string; group: string; model: string }) {
  const history = usePriceHistory(upstreamId, group, model);
  const [view, setView] = useState<'real' | 'listed'>('real');
  const [component, setComponent] = useState<Component>('input');
  const data = history.data;

  const versions = useMemo<Version[]>(() => {
    const steps = (data?.steps ?? []).filter(step => step.listed || step.multiplier !== null);
    const result: Version[] = [];
    for (const step of steps) {
      const last = result.at(-1);
      if (last && last.multiplier === step.multiplier && samePrices(last.listed, step.listed)) continue;
      if (last) last.until = step.at;
      result.push({ from: step.at, until: null, multiplier: step.multiplier, listed: step.listed, real: step.real, changes: [] });
    }
    // Each version is tagged with the changes that started it, for "seen in" and "silent".
    for (const change of data?.changes ?? []) {
      const version = [...result].reverse().find(item => item.from <= change.at) ?? result[0];
      version?.changes.push(change);
    }
    return result;
  }, [data]);

  if (history.isLoading) return <LoadingState shape="chart" />;
  if (history.isError) return <ErrorState error={history.error} retry={() => void history.refetch()} />;
  if (!data || versions.length === 0) return <EmptyState title="No history yet" description="This group has no syncs or logs with pricing in them yet." />;

  const unit = data.unit;
  const pick = (version: Version) => (view === 'real' ? version.real : version.listed);
  const available = COMPONENTS.filter(item => versions.some(version => version.listed?.[item] !== undefined));
  const shown = available.includes(component) ? component : available[0] ?? 'input';
  const format = (value: number | null | undefined) => view === 'real' ? usd(value) : amount(value, unit);
  const first = versions[0]!, now = versions.at(-1)!;
  const priceChanged = versions.some((version, index) => index > 0 && !samePrices(version.listed, versions[index - 1]!.listed));
  const multiplierChanged = versions.some(version => version.multiplier !== first.multiplier);
  const firstValue = pick(first)?.[shown] ?? null, nowValue = pick(now)?.[shown] ?? null;
  const overall = firstValue && nowValue !== null ? Math.round((nowValue / firstValue - 1) * 1000) / 10 : null;

  const points = versions.map((version, index) => ({ key: index, label: day(version.from), price: pick(version)?.[shown] ?? null, multiplier: version.multiplier }));
  const domain = (values: Array<number | null>): [number, number] => {
    const present = values.filter((value): value is number => value !== null);
    if (!present.length) return [0, 1];
    const low = Math.min(...present), high = Math.max(...present), pad = (high - low || high || 1) * 0.25;
    return [Math.max(0, low - pad), high + pad];
  };

  return <div className="pd-history">
    <div className="pd-history-summary">
      <div><span className="pd-muted">Now</span><strong>{format(nowValue)}</strong><small className="pd-muted">{LABELS[shown]} per 1M</small></div>
      <div><span className="pd-muted">First seen · {day(first.from)}</span><strong>{format(firstValue)}</strong><small className="pd-muted">earliest sync or log</small></div>
      <div><span className="pd-muted">Change since then</span><strong className={overall === null || overall === 0 ? '' : overall > 0 ? 'pd-text-danger' : 'pd-text-success'}>{overall === null ? '—' : percent(overall)}</strong><small className="pd-muted">{versions.length - 1} change{versions.length === 2 ? '' : 's'}</small></div>
      <div><span className="pd-muted">Group multiplier</span><strong>{multiplier(now.multiplier)}</strong><small className="pd-muted">{multiplierChanged ? `was ${multiplier(first.multiplier)}` : 'unchanged'}</small></div>
    </div>

    <div className="pd-history-controls">
      {available.length > 1 && <Segmented label="Price shown" value={shown} onChange={setComponent} options={available.map(item => ({ id: item, label: LABELS[item] }))} />}
      <Segmented label="Currency" value={view} onChange={setView} options={[{ id: 'real', label: 'Real cost (USD)' }, { id: 'listed', label: `Panel price (${unit === 'CNY' ? '¥' : '$'})` }]} />
    </div>

    {versions.length === 1
      ? <div className="pd-history-steady"><CheckCircle2 size={17} /><div>
          <strong>No price changes since {day(first.from)}</strong>
          <span>{data.note && !first.listed ? data.note : `${LABELS[shown]} has been ${format(firstValue)} per 1M the whole time, at ${multiplier(first.multiplier)}.`}</span>
        </div></div>
      : <div className="pd-history-charts">
          {priceChanged && <div className="pd-chart">
            <h4>{LABELS[shown]} price per 1M tokens <span className="pd-muted">· one point per change</span></h4>
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={points} margin={{ top: 22, right: 28, bottom: 0, left: 4 }}>
                <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
                <XAxis dataKey="label" stroke="var(--muted-foreground)" fontSize={11} tickLine={false} padding={{ left: 24, right: 24 }} />
                <YAxis stroke="var(--muted-foreground)" fontSize={11} tickLine={false} axisLine={false} width={66} tickFormatter={value => format(Number(value))} domain={domain(points.map(point => point.price))} />
                <Tooltip formatter={value => [format(Number(value)), LABELS[shown]]} contentStyle={{ background: 'var(--elevated)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }} />
                <Line type="stepAfter" dataKey="price" stroke="var(--primary)" strokeWidth={2} dot={{ r: 4, fill: 'var(--primary)' }} isAnimationActive={false}>
                  <LabelList dataKey="price" position="top" formatter={(value: unknown) => format(Number(value))} fill="var(--foreground)" fontSize={11} />
                </Line>
              </LineChart>
            </ResponsiveContainer>
          </div>}
          {multiplierChanged && <div className="pd-chart">
            <h4>Group {group} multiplier <span className="pd-muted">· one point per change</span></h4>
            <ResponsiveContainer width="100%" height={150}>
              <LineChart data={points} margin={{ top: 22, right: 28, bottom: 0, left: 4 }}>
                <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
                <XAxis dataKey="label" stroke="var(--muted-foreground)" fontSize={11} tickLine={false} padding={{ left: 24, right: 24 }} />
                <YAxis stroke="var(--muted-foreground)" fontSize={11} tickLine={false} axisLine={false} width={66} tickFormatter={value => `×${Number(Number(value).toPrecision(3))}`} domain={domain(points.map(point => point.multiplier))} />
                <Tooltip formatter={value => [`×${value}`, 'Multiplier']} contentStyle={{ background: 'var(--elevated)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }} />
                <Line type="stepAfter" dataKey="multiplier" stroke="var(--warning)" strokeWidth={2} dot={{ r: 4, fill: 'var(--warning)' }} isAnimationActive={false}>
                  <LabelList dataKey="multiplier" position="top" formatter={(value: unknown) => `×${value}`} fill="var(--foreground)" fontSize={11} />
                </Line>
              </LineChart>
            </ResponsiveContainer>
          </div>}
        </div>}

    <div className="pd-history-table">
      <h4>Price history <span className="pd-muted">· newest first, per 1M tokens{view === 'real' ? ', real USD at today’s cost of balance' : `, as the panel charged it`}</span></h4>
      <div className="data-table-wrap"><table className="pd-mini-table">
        <thead><tr><th>From</th><th>Until</th><th className="align-right">Multiplier</th>{available.map(item => <th key={item} className="align-right">{LABELS[item]}</th>)}<th className="align-right">Change</th><th>Seen in</th></tr></thead>
        <tbody>{[...versions].reverse().map((version, index, list) => {
          const previous = list[index + 1];
          const before = previous ? pick(previous)?.[shown] : undefined, after = pick(version)?.[shown];
          const change = previous && before && after !== undefined ? Math.round((after / before - 1) * 1000) / 10 : null;
          const multiplierMove = previous && previous.multiplier !== version.multiplier;
          return <tr key={version.from}>
            <td>{dateTime(version.from)}</td>
            <td>{version.until ? dateTime(version.until) : <Badge tone="success">Now</Badge>}</td>
            <td className={`align-right mono${multiplierMove ? ' pd-strong' : ''}`}>{multiplier(version.multiplier)}</td>
            {available.map(item => <td key={item} className={`align-right mono${previous && pick(previous)?.[item] !== pick(version)?.[item] ? ' pd-strong' : ''}`}>{format(pick(version)?.[item])}</td>)}
            <td className="align-right">{change === null || change === 0 ? (previous ? <span className="pd-muted">{multiplierMove ? 'multiplier' : '—'}</span> : <span className="pd-muted">first seen</span>) : <span className={`pd-change-pct ${change > 0 ? 'up' : 'down'}`}>{change > 0 ? <TrendingUp size={12} /> : <TrendingDown size={12} />}{percent(change)}</span>}</td>
            <td><span className="pd-evidence">
              {!previous ? <span className="pd-muted">—</span> : <>
                {version.changes.some(item => item.evidence.includes('sync')) && <Badge><Server size={11} /> Price list</Badge>}
                {version.changes.some(item => item.evidence.includes('logs')) && <Badge tone="info"><ScrollText size={11} /> Logs</Badge>}
                {version.changes.some(item => item.silent) && <Badge tone="danger"><EyeOff size={11} /> Silent</Badge>}
              </>}
            </span></td>
          </tr>;
        })}</tbody>
      </table></div>
    </div>
  </div>;
}
