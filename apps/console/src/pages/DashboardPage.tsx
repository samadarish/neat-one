import { useRef, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  AlertCircle, BarChart3, CircleDollarSign, Clock3, Database,
  Gift, KeyRound, Layers3, RefreshCw, Send, WalletCards,
} from 'lucide-react';
import type { Dashboard, Subscription } from '@kineticrouter/portal-contract';
import { LiveTrafficCard } from '../components/LiveTraffic';
import { QuickIntegration } from '../components/QuickIntegration';
import { Button, Card, ErrorState, PageHeader, Skeleton, TweenedFigure } from '../components/Ui';
import { portalApi } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatLatency, formatMoney, formatNumber } from '../lib/format';

export function DashboardPage() {
  const { capabilities } = useAuth();
  const query = useQuery({ queryKey: ['dashboard'], queryFn: ({ signal }) => portalApi<Dashboard>('/dashboard', { signal }) });
  const readiness = useQuery({ queryKey: ['readiness'], queryFn: ({ signal }) => readReadiness(signal), retry: false, staleTime: 60_000 });
  const refreshing = query.isFetching || readiness.isFetching;
  // Counts that arrive while the reader watches count up once; counts already
  // known when the page opens (a return visit) are shown as they are. Money and
  // latency are never shown counting, so no one sees a balance that is not theirs.
  const arrivedLive = useRef(query.isLoading);
  async function refresh() {
    if (refreshing) return;
    await Promise.all([query.refetch({ cancelRefetch: false }), readiness.refetch({ cancelRefetch: false })]);
  }
  const refreshButton = <Button variant="secondary" aria-label="Refresh dashboard" aria-busy={refreshing} disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={15} className={refreshing ? 'spin' : undefined} aria-hidden="true" />{refreshing ? 'Refreshing…' : 'Refresh'}</Button>;
  // An account that runs on a subscription can sit at a zero balance by design, so
  // subscriptions are looked up, only when the balance is low, before saying so.
  const mayBeLow = isBalanceLow(query.data?.user);
  const subscriptionsOffered = capabilities?.subscriptions !== false;
  const subscriptions = useQuery({
    queryKey: ['subscriptions'], queryFn: ({ signal }) => portalApi<Subscription[]>('/subscriptions', { signal }),
    enabled: mayBeLow && subscriptionsOffered, staleTime: 60_000, retry: false,
  });
  const lowBalance = mayBeLow && (!subscriptionsOffered || subscriptions.isError || (subscriptions.isSuccess && !subscriptions.data.some(subscription => subscription.status === 'active')));
  if (query.isLoading) return <><PageHeader title="Dashboard" description="Your kineticRouter account at a glance." action={refreshButton} /><DashboardSkeleton /></>;
  if (!query.data) return <><PageHeader title="Dashboard" action={refreshButton} /><ErrorState error={query.error} retry={() => void query.refetch({ cancelRefetch: false })} /></>;

  const { user, stats } = query.data;
  const accountName = user.username || user.email?.split('@')[0] || 'there';
  const cachedTokens = stats.totalCacheReadTokens + stats.totalCacheCreationTokens;
  const readinessState = readiness.isLoading ? 'checking' : readiness.isError ? 'unavailable' : readiness.data?.status ?? 'unavailable';
  const readinessLabel = readinessState === 'ready' ? 'Service ready' : readinessState === 'degraded' ? 'Service degraded' : readinessState === 'checking' ? 'Checking status' : 'Status unavailable';

  return <div className="overview-page">
    <section className="overview-welcome" aria-labelledby="overview-title">
      <div className="overview-welcome-copy">
        <div className="overview-kicker">
          <span>{accountName}</span>
          <span className={`readiness-badge ${readinessState}`}><i />{readinessLabel}</span>
        </div>
        <h1 id="overview-title">Dashboard</h1>
        <p>Account balance, usage, and connection details.</p>
      </div>
      <div className="overview-actions" aria-label="Account actions">
        {refreshButton}
        {capabilities?.redeemWrites && user.runMode !== 'simple' && <Link className="button button-secondary" to="/redeem"><Gift size={15} />Redeem balance</Link>}
        {capabilities?.keyWrites && <Link className="button button-primary" to="/api-keys"><KeyRound size={15} />Create API Key</Link>}
        <Link className="button button-secondary" to="/usage"><BarChart3 size={15} />Detailed statistics</Link>
      </div>
    </section>

    {(query.error || readiness.error) && <div className="info-banner" role="alert"><AlertCircle size={17} aria-hidden="true" /><div><strong>Some dashboard information could not be updated.</strong><span>{query.error ? 'Showing previously loaded account data. ' : ''}{readiness.error ? 'Service status is unavailable. ' : ''}Use Refresh to try again.</span></div></div>}
    <section className="overview-kpi-grid" aria-label="Account statistics">
      <DashboardMetric label="Total Balance" value={formatMoney(user.balance)} helper={lowBalance ? 'Low balance' : 'Available credit'} icon={<WalletCards size={18} />}
        tone={lowBalance ? 'warning' : undefined}
        action={lowBalance && capabilities?.redeemWrites ? <Link className="overview-kpi-action" to="/redeem">Redeem balance</Link> : undefined} />
      <DashboardMetric countUp={arrivedLive.current} label="Available Keys" value={formatNumber(stats.activeApiKeys)} helper={`${formatNumber(stats.totalApiKeys)} total`} icon={<KeyRound size={18} />} />
      <DashboardMetric label="Billed cost" value={formatMoney(stats.totalActualCost, 4)} helper="Lifetime spend" icon={<CircleDollarSign size={18} />} />
      <DashboardMetric countUp={arrivedLive.current} label="Total Tokens" value={formatNumber(stats.totalTokens)} helper={`${formatNumber(stats.totalInputTokens)} in / ${formatNumber(stats.totalOutputTokens)} out`} icon={<Layers3 size={18} />} />
      <DashboardMetric countUp={arrivedLive.current} label="Total Requests" value={formatNumber(stats.totalRequests)} helper="All time" icon={<Send size={18} />} />
      <DashboardMetric label="Average Latency" value={formatLatency(stats.averageDurationMs)} helper="Across all requests" icon={<Clock3 size={18} />} />
      <DashboardMetric countUp={arrivedLive.current} label="Cached Tokens" value={formatNumber(cachedTokens)} helper={`${formatNumber(stats.totalCacheReadTokens)} read / ${formatNumber(stats.totalCacheCreationTokens)} created`} icon={<Database size={18} />} />
      <LiveTrafficCard />
    </section>
    <QuickIntegration />
  </div>;
}

function DashboardMetric({ label, value, helper, icon, tone, action, countUp }: { label: string; value: string; helper: string; icon: ReactNode; tone?: 'warning'; action?: ReactNode; countUp?: boolean }) {
  return <Card className={`overview-kpi${tone ? ` overview-kpi-${tone}` : ''}`}>
    <div className="overview-kpi-heading"><span className="overview-kpi-icon">{icon}</span></div>
    <span className="overview-kpi-label">{label}</span>
    <strong><TweenedFigure text={value} countUp={countUp} /></strong>
    <small>{helper}</small>
    {action}
  </Card>;
}

/** Used when the customer has not set their own balance alert. */
const LOW_BALANCE_FALLBACK = 1;

/**
 * Low means under the customer's own alert amount when they set one, otherwise
 * under one unit of credit. Accounts in simple mode do not spend from a balance.
 */
function isBalanceLow(user: Dashboard['user'] | undefined): boolean {
  if (!user || user.runMode === 'simple') return false;
  const balance = Number(user.balance), own = Number(user.balanceNotifyThreshold);
  if (!Number.isFinite(balance)) return false;
  return balance < (user.balanceNotifyEnabled && Number.isFinite(own) && own > 0 ? own : LOW_BALANCE_FALLBACK);
}

/** The same grid and cards as the loaded page, so nothing moves when the figures arrive. */
function DashboardSkeleton() {
  return <section className="overview-kpi-grid" role="status" aria-busy="true">
    <span className="sr-only">Loading account overview</span>
    {[0, 1, 2, 3, 4, 5, 6, 7].map(item => <Card className="overview-kpi" key={item}>
      <Skeleton className="kpi-skeleton-icon" /><Skeleton className="kpi-skeleton-label" /><Skeleton className="kpi-skeleton-value" /><Skeleton className="kpi-skeleton-helper" />
    </Card>)}
  </section>;
}

type ReadinessResponse = { status: 'ready' | 'degraded'; upstream?: string; sessions?: string };

async function readReadiness(signal: AbortSignal): Promise<ReadinessResponse> {
  const response = await fetch('/readyz', { credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
  const payload: unknown = await response.json().catch(() => null);
  if (!payload || typeof payload !== 'object' || !('status' in payload)) throw new Error('Readiness status is unavailable.');
  const status = (payload as { status?: unknown }).status;
  if (status !== 'ready' && status !== 'degraded') throw new Error('Readiness status is unavailable.');
  if (status === 'ready' && !response.ok) throw new Error('Readiness status is unavailable.');
  return payload as ReadinessResponse;
}
