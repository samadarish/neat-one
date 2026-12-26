import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowRight, Gauge, LoaderCircle, Pin, PinOff, Plus, Route, Zap } from 'lucide-react';
import type { OwnAccount, RouteTestMode, Upstream, UpstreamInput } from '@kineticrouter/portal-contract/upstreams';
import { Badge, Button, Card, ErrorState } from '../../components/Ui';
import { Segmented } from './ProviderUi';
import { AddressSwitchModal, type AddressSwitch } from './AddressSwitchModal';
import { SpeedTestModal } from './SpeedTestModal';
import type { Notify } from './Toast';
import { dayText, nextText, useChangeOff, useDashboardMode, useOwn, useSaveUpstream, useTestRoutes } from '../lib/upstreams';
import { domainOnly, hostLabel, inputFromUpstream, originOrNull, routeStatusText, routeStatusTone } from '../lib/addresses';
import { dateTime, relative } from '../lib/format';
import { ProgressLine } from './SendProgress';
import { OpenLink } from './Layout';

/**
 * With background work on (Stage 4), when the free quick test runs again by
 * itself: every 6 hours, or not before a model test is 7 days old, since a
 * quick test would replace its result. Nothing while background work is off.
 */
function nextRouteTest(route: Upstream['route'], now = Date.now()): string | undefined {
  if (!route.nextTestAt) return undefined;
  if (route.mode === 'model' && route.testedAt && Date.parse(route.nextTestAt) > now) return `Kept until ${dayText(route.nextTestAt)}: the free quick test does not replace a model test for 7 days.`;
  return `${route.testedAt ? 'Tested again' : 'Tested'} every 6 hours, ${nextText(route.nextTestAt, now)}.`;
}

/**
 * Every API address of the provider, timed from this dashboard's server
 * (which matches your Sub2API's view only when they share a host), and which
 * of your Sub2API accounts use which. Switch and Move open a preview of the
 * address switch; a model request opens the model speed test, which spends a
 * little balance, so it is previewed too.
 */
export function RoutesTab({ upstream, onNotice, onEdit }: { upstream: Upstream; onNotice: Notify; onEdit(): void }) {
  const own = useOwn();
  const test = useTestRoutes();
  const saveProvider = useSaveUpstream();
  const save = useMutation({
    mutationFn: (patch: Partial<Pick<UpstreamInput, 'preferredRoute' | 'routes'>>) =>
      saveProvider(inputFromUpstream(upstream, patch), upstream.id),
  });
  const { live, writesOff } = useDashboardMode();
  const switchOff = useChangeOff('accounts_route');
  const speedOff = useChangeOff('price_test', [upstream.platform]);
  const [mode, setMode] = useState<RouteTestMode>('quick');
  const [switching, setSwitching] = useState<AddressSwitch>();
  const [speedTest, setSpeedTest] = useState(false);
  const failing = upstream.lastSync.status === 'error' || !upstream.balanceRaw;
  const preferred = upstream.route.preferred;
  const fastest = upstream.route.fastest;
  const accounts = (own.data?.accounts ?? []).filter(account => account.match.upstreamId === upstream.id);
  const onRoute = (url: string) => accounts.filter(account => account.match.route === url);
  const unlisted = accounts.filter(account => !account.match.route && account.baseUrl);
  const unlistedHosts = [...new Set(unlisted.map(account => originOrNull(account.baseUrl!)).filter((value): value is string => Boolean(value)))];
  // Accounts matched by domain only cannot be switched until their address is listed (the banner below offers to add it).
  const movable = accounts.filter(account => !domainOnly(account));
  const elsewhere = movable.filter(account => account.baseUrl && account.match.route !== preferred);
  const medians = upstream.routes.map(route => route.test?.medianMs ?? 0);
  const slowest = Math.max(...medians, 1);
  const preferredTest = upstream.routes.find(route => route.url === preferred)?.test;
  const panelTest = upstream.routes[0]?.test;
  const nextTest = nextRouteTest(upstream.route);
  const busy = save.isPending;
  /** Moving accounts changes your Sub2API: off with a reason where address switches are off. */
  const moveOff = busy || Boolean(switchOff);
  // A model request spends balance through a temporary key, so it is a change too, previewed in its own dialog.
  const testMode: RouteTestMode = speedOff ? 'quick' : mode;

  const runTest = () => testMode === 'model' ? setSpeedTest(true) : test.mutate({ id: upstream.id }, {
    onSuccess: result => onNotice(result.route.fastest ? `Fastest: ${hostLabel(result.route.fastest)}.` : 'No address answered every request.', undefined, result.route.fastest ? 'info' : 'warning'),
    onError: error => onNotice(error.message, undefined, 'error'),
  });
  const pin = (url: string | null) => save.mutate({ preferredRoute: url }, {
    onSuccess: () => onNotice(url ? `${hostLabel(url)} is now the address to use.` : 'The fastest address is used again.'),
    onError: error => onNotice(error.message, undefined, 'error'),
  });
  const move = (list: OwnAccount[], url: string) => setSwitching({ accounts: list, url });
  const addHost = (url: string) => save.mutate({ routes: [...upstream.routes.filter(route => !route.panel).map(route => ({ url: route.url, label: route.label })), { url, label: '' }] }, {
    onSuccess: () => { onNotice(`${hostLabel(url)} added. Testing every address…`); runTest(); },
    onError: error => onNotice(error.message, undefined, 'error'),
  });

  return <div className="pd-routes">
    <Card className="pd-routes-head">
      <div>
        <h2>API addresses</h2>
        <p className="pd-muted">Timed from this dashboard’s server. That matches what your Sub2API sees only when both run on the same host. {upstream.route.testedAt
          ? <>Last tested {relative(upstream.route.testedAt)} ({dateTime(upstream.route.testedAt)}) with {upstream.route.mode === 'model' ? 'a model request (time to first token)' : 'the free quick test (server reply time)'}.</>
          : 'Not tested yet.'}{nextTest && ` ${nextTest}`}</p>
      </div>
      <div className="pd-routes-controls">
        <Segmented label="Test type" value={testMode} onChange={setMode} options={[
          { id: 'quick', label: 'Quick · free', title: '5 requests to /v1/models per address, no key needed' },
          { id: 'model', label: 'Model request · ~$0.001', disabled: failing || Boolean(speedOff), title: speedOff ?? (failing ? 'Needs a working sign-in and some balance' : '3 one-token requests per address, timed to the first token, through a temporary key: previewed first') },
        ]} />
        <Button onClick={runTest} disabled={test.isPending}>{test.isPending ? <LoaderCircle className="spin" size={15} /> : <Gauge size={15} />} {test.isPending ? 'Testing…' : testMode === 'model' ? 'Test speed…' : 'Test speed'}</Button>
        <Button variant="secondary" onClick={onEdit}><Plus size={15} /> Add or edit addresses</Button>
      </div>
      {test.isPending && <ProgressLine label={`Timing ${upstream.routes.length} address${upstream.routes.length === 1 ? '' : 'es'}: 5 requests each to /v1/models…`} />}
    </Card>

    {preferredTest && <div className={`pd-banner ${elsewhere.length ? 'pd-banner-brand' : 'pd-banner-ok'}`}>
      <Zap size={17} />
      <div>
        <strong>{upstream.route.pinned ? 'Pinned' : 'Fastest'}: {hostLabel(preferred)}{preferredTest.medianMs !== null && ` · ${preferredTest.medianMs} ms`}
          {panelTest?.medianMs && preferredTest.medianMs && preferred !== upstream.routes[0]?.url && panelTest.medianMs > preferredTest.medianMs ? ` · ${(panelTest.medianMs / preferredTest.medianMs).toFixed(1)}× faster than the panel address` : ''}</strong>
        <span>{elsewhere.length
          ? `${elsewhere.length} of your ${accounts.length} account${accounts.length === 1 ? '' : 's'} on ${upstream.name} use${elsewhere.length === 1 ? 's' : ''} another address: ${elsewhere.map(account => account.name).join(', ')}.`
          : accounts.length ? `All your accounts on ${upstream.name} already use it.` : `None of your Sub2API accounts use ${upstream.name} yet.`}</span>
      </div>
      {elsewhere.length > 0 && <Button onClick={() => move(elsewhere, preferred)} disabled={moveOff} title={switchOff}><Route size={15} /> Switch {elsewhere.length === 1 ? 'it' : `all ${elsewhere.length}`}</Button>}
    </div>}

    <Card className="table-card">
      <div className="data-table-wrap"><table className="data-table pd-routes-table">
        <thead><tr><th>Address</th><th>Result</th><th className="align-right">Median</th><th className="align-right">Range</th><th className="align-right">Got through</th><th>Your accounts</th><th className="align-right">Actions</th></tr></thead>
        <tbody>{upstream.routes.map(route => {
          const using = onRoute(route.url);
          const isPreferred = route.url === preferred;
          const others = movable.filter(account => account.baseUrl && account.match.route !== route.url);
          return <tr key={route.url} className={isPreferred ? 'pd-route-preferred' : ''}>
            <td>
              <div className="mono pd-route-address"><OpenLink url={route.url}>{hostLabel(route.url)}</OpenLink></div>
              <div className="pd-route-tags">
                {route.label && <span className="pd-muted">{route.label}</span>}
                {route.panel && <Badge>Panel</Badge>}
                {route.url === fastest && <Badge tone="success"><Zap size={11} /> Fastest</Badge>}
                {isPreferred && upstream.route.pinned && <Badge tone="info"><Pin size={11} /> Pinned</Badge>}
              </div>
            </td>
            <td>{route.test
              ? <><Badge tone={routeStatusTone[route.test.status]}>{routeStatusText[route.test.status]}</Badge>{route.test.error && <small className="pd-muted pd-block">{route.test.error}</small>}</>
              : <span className="pd-muted">Not tested</span>}</td>
            <td className="align-right">
              {route.test?.medianMs != null ? <div className="pd-latency"><span className="mono">{route.test.medianMs} ms</span><i style={{ width: `${Math.max(6, route.test.medianMs / slowest * 100)}%` }} className={`pd-latency-${route.test.status}`} /></div> : <span className="pd-muted">—</span>}
            </td>
            <td className="align-right mono pd-muted">{route.test?.minMs != null ? `${route.test.minMs}–${route.test.maxMs} ms` : '—'}</td>
            <td className="align-right mono">{route.test ? `${route.test.ok}/${route.test.samples}` : '—'}</td>
            <td>{using.length ? <div className="pd-route-accounts">{using.map(account => <span key={account.id} className="pd-account-chip">{account.name}</span>)}</div> : <span className="pd-muted">None</span>}</td>
            <td className="align-right"><div className="pd-route-actions">
              {isPreferred && upstream.route.pinned
                ? <Button variant="ghost" onClick={() => pin(null)} disabled={busy} title="Go back to using the fastest address"><PinOff size={14} /> Unpin</Button>
                : !isPreferred && <Button variant="ghost" onClick={() => pin(route.url)} disabled={busy || route.test?.status === 'down'} title="Use this address even when another tests faster"><Pin size={14} /> Use this</Button>}
              {others.length > 0 && route.test?.status !== 'down' && <Button variant="ghost" onClick={() => move(others, route.url)} disabled={moveOff} title={switchOff ?? `Point ${others.map(account => account.name).join(', ')} here`}><ArrowRight size={14} /> Move {others.length} here</Button>}
            </div></td>
          </tr>;
        })}</tbody>
      </table></div>
      {upstream.routes.length === 1 && <p className="pd-hint pd-table-hint">Only one address so far. If this provider gives you others (cf., cdn., …), add them to compare their speed.</p>}
    </Card>

    {unlistedHosts.length > 0 && <div className="pd-banner pd-banner-warning">
      <Route size={17} />
      <div>
        <strong>Your accounts also use {unlistedHosts.map(hostLabel).join(', ')}, which {unlistedHosts.length === 1 ? 'is' : 'are'} not in this list</strong>
        <span>{unlisted.map(account => `${account.name} → ${hostLabel(account.baseUrl!)}`).join(' · ')}. They were matched to {upstream.name} by domain. Add {unlistedHosts.length === 1 ? 'it' : 'them'} to test {unlistedHosts.length === 1 ? 'its' : 'their'} speed too, and before any change to those accounts.</span>
      </div>
      <div className="pd-banner-actions">{unlistedHosts.map(url => <Button key={url} variant="secondary" onClick={() => addHost(url)} disabled={busy || test.isPending}><Plus size={14} /> Add {hostLabel(url)}</Button>)}</div>
    </div>}

    {own.isError && <ErrorState error={own.error} retry={() => void own.refetch()} />}
    <p className="pd-hint">Switching an account changes its base URL on your Sub2API and keeps any path such as /v1. Every switch is previewed, logged and can be undone. {live ? (writesOff ? `${writesOff} That includes switching addresses and the model-request speed test.` : '') : 'In this demo the change stays in the demo.'}</p>
    <AddressSwitchModal upstream={upstream} target={switching} onClose={() => setSwitching(undefined)} onNotice={onNotice} />
    <SpeedTestModal upstream={upstream} open={speedTest} onClose={() => setSpeedTest(false)} onNotice={onNotice} />
  </div>;
}
