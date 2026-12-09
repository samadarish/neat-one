import { Gauge, LoaderCircle, Plus, Trash2, Zap } from 'lucide-react';
import type { RouteTestResult } from '@kineticrouter/portal-contract/upstreams';
import { Badge } from '../../components/Ui';
import { useRouteDraftTest } from '../lib/upstreams';
import { hostLabel, normalizeAddress, originOrNull, routeStatusText, routeStatusTone } from '../lib/addresses';

export type RouteDraft = { url: string; label: string };

/** One address's last result: status, median and how many attempts got through. */
export function RouteResult({ test, fastest }: { test?: RouteTestResult | null; fastest?: boolean }) {
  if (!test) return <span className="pd-muted">Not tested</span>;
  return <span className="pd-route-result">
    {fastest && <Badge tone="success"><Zap size={11} /> Fastest</Badge>}
    <Badge tone={routeStatusTone[test.status]}>{routeStatusText[test.status]}</Badge>
    <span className="mono">{test.medianMs === null ? '—' : `${test.medianMs} ms`}</span>
    <small className="pd-muted">{test.ok}/{test.samples}</small>
  </span>;
}

/**
 * The provider's API addresses in the form: the panel address, plus any
 * others it gives you (cf., cdn., …). Testing them here, before saving, shows
 * which is fastest; that one is used unless you pick another.
 */
export function RoutesEditor({ baseUrl, routes, preferred, onRoutes, onPreferred, invalid, saved }: {
  baseUrl: string; routes: RouteDraft[]; preferred: string;
  onRoutes(routes: RouteDraft[]): void; onPreferred(url: string): void;
  invalid(field: string): string;
  /** Results from the provider's last test, when editing. */
  saved?: RouteTestResult[];
}) {
  const test = useRouteDraftTest();
  const results = test.data?.results ?? saved ?? [];
  const fastest = test.data ? test.data.fastest : null;
  const resultFor = (value: string) => { const origin = originOrNull(value); return origin ? results.find(result => result.url === origin) : undefined; };
  const addresses = [originOrNull(baseUrl), ...routes.map(route => originOrNull(route.url))].filter((value): value is string => Boolean(value));
  const update = (index: number, patch: Partial<RouteDraft>) => { onRoutes(routes.map((route, at) => at === index ? { ...route, ...patch } : route)); test.reset(); };

  const run = () => {
    const extra = routes.map(route => ({ url: normalizeAddress(route.url), label: route.label.trim() })).filter(route => route.url);
    test.mutate({ baseUrl: normalizeAddress(baseUrl), routes: extra });
  };

  return <div className="pd-routes-editor">
    <div className="pd-route-row pd-route-panel">
      <span className="mono pd-route-address">{originOrNull(baseUrl) ? hostLabel(originOrNull(baseUrl)!) : <span className="pd-muted">Enter the panel address above</span>}</span>
      <span className="pd-muted">Panel address</span>
      <RouteResult test={resultFor(baseUrl)} fastest={fastest !== null && fastest === originOrNull(baseUrl)} />
      <span />
    </div>
    {routes.map((route, index) => <div key={index} className="pd-route-row">
      <input className={`field-input mono ${invalid(`routes.${index}.url`)}`} value={route.url} onChange={event => update(index, { url: event.target.value })} placeholder="cf.provider.com" inputMode="url" spellCheck={false} aria-label={`Address ${index + 2}`} />
      <input className="field-input" value={route.label} onChange={event => update(index, { label: event.target.value })} placeholder="Label, e.g. Cloudflare" maxLength={40} aria-label={`Label for address ${index + 2}`} />
      <RouteResult test={resultFor(route.url)} fastest={fastest !== null && fastest === originOrNull(route.url)} />
      <button type="button" className="button button-ghost pd-icon-button" onClick={() => { onRoutes(routes.filter((_, at) => at !== index)); test.reset(); }} aria-label={`Remove ${route.url || 'this address'}`}><Trash2 size={14} /></button>
    </div>)}
    <div className="pd-routes-actions">
      <button type="button" className="button button-ghost" onClick={() => onRoutes([...routes, { url: '', label: '' }])} disabled={routes.length >= 20}><Plus size={14} /> Add address</button>
      <button type="button" className="button button-secondary" onClick={run} disabled={test.isPending || !originOrNull(baseUrl)}>{test.isPending ? <LoaderCircle className="spin" size={14} /> : <Gauge size={14} />} {test.isPending ? 'Testing…' : 'Test speed'}</button>
      <label className="pd-inline-field"><span>Use</span>
        <select className="compact-select" value={preferred} onChange={event => onPreferred(event.target.value)}>
          <option value="">The fastest, automatically</option>
          {addresses.map(address => <option key={address} value={address}>{hostLabel(address)}</option>)}
        </select>
      </label>
    </div>
    {test.isError && <p className="pd-form-error" role="alert">{test.error.message}</p>}
    <p className="pd-hint">{test.data
      ? fastest ? `Fastest: ${hostLabel(fastest)}. Timed from this server, where your Sub2API’s requests leave from: 5 free requests to each address, no key needed.` : 'No address answered every request. Check the addresses, or try again.'
      : 'Many providers give several addresses for the same panel (cf., cdn., …). Test speed times each one from this server, for free.'}</p>
  </div>;
}
