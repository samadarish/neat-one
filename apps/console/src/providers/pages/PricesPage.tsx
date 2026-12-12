import { useMemo, useState } from 'react';
import { AlertTriangle, ScrollText, Search, Unlink } from 'lucide-react';
import { CHARGED_MISMATCH_PCT, PRICE_MOVE_PCT, vendors, type CompareView, type CompareViewRow, type CompareViewSource, type Vendor } from '@kineticrouter/portal-contract/upstreams';
import { marginPct } from '@kineticrouter/upstream-client';
import { Modal } from '../../components/Modal';
import { Button, Card, EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { Segmented, compareSourceWords } from '../components/ProviderUi';
import { ProviderGroupName, ReadAt, ReportNotes, SourceLine, Toolbar } from '../components/Layout';
import { ChangesTable } from '../components/ChangesTable';
import { SectionBar } from './sections';
import { readTimeOf, useCatalog, useChanges, useCompare, useOwn, useSaveSettings, useSettings, useUpstreams } from '../lib/upstreams';
import { useQueryState } from '../lib/query-state';
import { componentValue, marginTone, multiplier, notServedText, percent, usd, type Component } from '../lib/format';

const vendorLabels: Record<Vendor, string> = { openai: 'OpenAI', anthropic: 'Anthropic', grok: 'Grok', deepseek: 'DeepSeek', zhipu: 'Zhipu', moonshot: 'Moonshot', gemini: 'Gemini', minimax: 'MiniMax', meta: 'Meta' };
type Blend = { input: number; output: number };
/** The full list of one model gets a search box once it is longer than this. */
const FIND_FROM = 12;

// ---------------------------------------------------------------- Compare

/**
 * What each model really costs at the providers, next to what one of your
 * groups earns. Each model shows its cheapest few provider groups and any
 * serving it now, so the table stays the same width however many providers
 * there are; “Show all” lists every one for one model, and the provider
 * filter (kept in the address, shared with Price changes) shows one
 * provider's groups instead.
 */
export function Compare({ onNotice }: { onNotice(message: string): void }) {
  const own = useOwn();
  const upstreams = useUpstreams();
  const [group, setGroup] = useState<string>();
  const [provider, setProvider] = useQueryState<string>('provider', 'all');
  const report = useCompare(group, provider === 'all' ? {} : { provider });
  const [vendor, setVendor] = useState<Vendor | 'all'>('all');
  const [component, setComponent] = useState<Component>('blended');
  const [only, setOnly] = useState<'sold' | 'priced' | 'all'>('sold');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<CompareViewRow>();
  const data = report.data;
  const words = search.trim().toLowerCase();
  const rows = useMemo(() => (data?.rows ?? []).filter(row => (vendor === 'all' || row.vendor === vendor)
    && (only === 'all' || (only === 'sold' ? row.sell !== null : row.priced > 0))
    && (!words || row.name.toLowerCase().includes(words) || row.catalogModelId.toLowerCase().includes(words))
    && (provider === 'all' || row.sources.some(source => source.upstreamId === provider))), [data, vendor, only, words, provider]);
  if (report.isLoading) return <><SectionBar view="compare" /><LoadingState shape="table" /></>;
  if (report.isError) return <><SectionBar view="compare" /><ErrorState error={report.error} retry={() => void report.refetch()} /></>;
  const blend = data!.blend;
  const presentVendors = vendors.filter(id => data!.rows.some(row => row.vendor === id && row.total));
  const selling = data!.sellingGroup?.name ?? 'the group';
  const providerName = provider === 'all' ? null : upstreams.data?.find(item => item.id === provider)?.name ?? provider;

  return <>
    <SectionBar view="compare" />
    <ReportNotes report={data} />
    <Card className="table-card">
      <Toolbar end={<label className="search-field pd-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search models" aria-label="Search models" /></label>}>
        <label className="pd-inline-field"><span>Sell as</span><select className="compact-select" value={data!.sellingGroup?.id ?? ''} onChange={event => setGroup(event.target.value)} aria-label="Your group to sell at">
          {own.data?.groups.map(item => <option key={item.id} value={item.id}>{item.name} {multiplier(item.multiplier)}</option>)}
        </select></label>
        <select className="compact-select" value={provider} onChange={event => setProvider(event.target.value)} aria-label="Provider"><option value="all">Cheapest providers</option>{upstreams.data?.map(upstream => <option key={upstream.id} value={upstream.id}>{upstream.name}</option>)}</select>
        <select className="compact-select" value={only} onChange={event => setOnly(event.target.value as typeof only)} aria-label="Models shown">
          <option value="sold">Models this group sells</option><option value="priced">Models any provider prices</option><option value="all">Every catalog model</option>
        </select>
        <select className="compact-select" value={vendor} onChange={event => setVendor(event.target.value as Vendor | 'all')} aria-label="Vendor"><option value="all">All vendors</option>{presentVendors.map(id => <option key={id} value={id}>{vendorLabels[id]}</option>)}</select>
        <Segmented label="Price shown" value={component} onChange={setComponent} options={[{ id: 'blended', label: `Blended ${blend.input}:${blend.output}` }, { id: 'input', label: 'Input' }, { id: 'output', label: 'Output' }]} />
      </Toolbar>
      {rows.length === 0 ? <EmptyState title="No prices to compare" description={providerName ? `${providerName} lists none of these models. Change the filters, or choose Cheapest providers.` : 'Change the filters, or sync a provider that offers these models.'} /> : <div className="data-table-wrap"><table className="data-table pd-compare">
        <thead><tr>
          <th>Model</th><th className="align-right" title={`What ${selling} earns per 1M tokens at your credit price`}>{selling} earns</th>
          <th>{providerName ? `${providerName}, and what serves it now` : `Cheapest ${data!.filter.shown}, and what serves it now`}</th><th className="align-right">Providers</th>
        </tr></thead>
        <tbody>{rows.map(row => <CompareRowView key={row.catalogModelId} row={row} component={component} blend={blend} onShowAll={() => setOpen(row)} />)}</tbody>
      </table></div>}
    </Card>
    <SourceLine>Each model shows {providerName ? <>the groups of <b>{providerName}</b></> : <>its {data!.filter.shown} cheapest provider groups</>}, by real cost after your top-ups, and any serving <b>{selling}</b> now (<span className="pd-now-key">In use</span>); <b>Show all</b> lists every one. Each price is per 1M tokens, with your margin against what {selling} earns underneath. <span className="pd-cheapest-key">Outlined</span> is the cheapest for that model by blended cost. <ScrollText size={11} /> means the price was worked out from usage logs. <AlertTriangle size={11} /> means the panel’s own logs charge {CHARGED_MISMATCH_PCT}% or more away from its price list, and the price is what they charge. What {selling} earns is from your Sub2API, <ReadAt at={readTimeOf(data!)} />. Models {selling} sells that are not in your catalog come last, matched to providers by name.</SourceLine>
    <Unmatched report={data!} onNotice={onNotice} />
    <ShowAllModal row={open} group={data!.sellingGroup?.id} selling={selling} component={component} blend={blend} onClose={() => setOpen(undefined)} />
  </>;
}

/** What the panel's logs charge against its price list, for a price's hover; null when the list shows it as free. */
function chargedNote(diffPct: number | null): string {
  return diffPct === null ? 'its logs charge for it although its price list shows it as free' : `its logs charge ${percent(diffPct)} against its price list`;
}

/** The mark on a price the logs disagree with: costs use what they charge. An over-charge, or a charge for what is listed free, is in danger. */
function ChargedMark({ source }: { source: CompareViewSource }) {
  if (source.logCheckPct === undefined) return null;
  return <AlertTriangle className={`pd-offer-alert${source.logCheckPct !== null && source.logCheckPct < 0 ? ' under' : ''}`} size={11} aria-label="Its logs charge a different price from its list" />;
}

/** One provider group's price for a model: the value shown, its margin and tone, and its hover. */
function priceOf(source: CompareViewSource, sell: number | null, component: Component, blend: Blend) {
  const where = `${source.upstreamName} · ${source.group}`;
  const charged = source.logCheckPct !== undefined ? `${where}: ${chargedNote(source.logCheckPct)}` : undefined;
  if (source.notServed) return { text: 'not served', muted: true, title: `${where}: ${notServedText(source.notServed)}.` };
  if (source.billing === 'per_request' && source.real.perRequest !== undefined) return { text: usd(source.real.perRequest), note: 'per call', title: charged ? `${charged}, so this is what they charge` : `${where}: ${compareSourceWords(source)}` };
  const value = source.billing === 'token' ? componentValue(source.real, component, blend) : null;
  if (value === null) return { text: source.source === 'missing' ? 'needs logs' : charged ? 'unknown' : '—', muted: true, title: charged ? `${charged}, and cannot show the price yet, so the cost is unknown` : `${where}: no price known yet` };
  const margin = marginPct(sell, value);
  return { text: usd(value), note: percent(margin), tone: marginTone(margin), title: charged ? `${charged}, so this is what they charge` : `${where}: ${compareSourceWords(source)}` };
}

/** One model: what your group earns, and its provider groups' prices side by side, wrapping rather than scrolling. */
function CompareRowView({ row, component, blend, onShowAll }: { row: CompareViewRow; component: Component; blend: Blend; onShowAll(): void }) {
  const sell = componentValue(row.sell, component, blend);
  const hidden = row.total - row.sources.length;
  return <tr>
    <td><div className="pd-model"><span className={`pd-vendor-dot pd-vendor-${row.vendor}`} />{row.name}</div>{row.notInCatalog && <small className="pd-muted pd-block" title="Your group sells it, but it is not in your model catalog: providers are matched by its name, and there is no official price.">Not in your catalog</small>}</td>
    <td className="align-right mono">{usd(sell)}</td>
    <td><div className="pd-offers">{row.sources.length ? row.sources.map((source, index) => {
      const price = priceOf(source, sell, component, blend);
      return <div key={`${source.upstreamId}\u0000${source.group}`} className={`pd-offer${price.tone ? ` pd-tone-${price.tone}` : ''}${index === row.cheapest ? ' pd-cheapest' : ''}${source.serving ? ' serving' : ''}`} title={price.title}>
        <ProviderGroupName upstreamId={source.upstreamId} upstreamName={source.upstreamName} group={source.group} to={`/admin/providers/${encodeURIComponent(source.upstreamId)}`} />
        <span className="pd-offer-price">
          <span className={`mono${price.muted ? ' pd-muted' : ''}`}>{price.text}</span>{price.note && <small>{price.note}</small>}
          <span className="pd-offer-marks">{source.source === 'usage_logs' && <ScrollText className="pd-offer-logs" size={11} aria-label="From usage logs" />}<ChargedMark source={source} /></span>
        </span>
        <small className="pd-muted mono">{multiplier(source.multiplier)}{source.serving && <> · <span className="pd-offer-now">In use</span></>}</small>
      </div>;
    }) : <span className="pd-muted">No provider lists it</span>}</div></td>
    <td className="align-right">{hidden > 0
      ? <button type="button" className="button button-secondary pd-show-all" onClick={onShowAll}>Show all {row.total}</button>
      : <span className="pd-muted">{row.total}</span>}</td>
  </tr>;
}

/** Every provider group that lists one model, read when opened: a list, so it stays narrow however long it is. */
function ShowAllModal({ row, group, selling, component, blend, onClose }: { row?: CompareViewRow; group?: string; selling: string; component: Component; blend: Blend; onClose(): void }) {
  const full = useCompare(group, row ? { model: row.catalogModelId } : {}, Boolean(row));
  const [find, setFind] = useState('');
  const model = full.data?.rows[0];
  const sell = row ? componentValue(row.sell, component, blend) : null;
  const words = find.trim().toLowerCase();
  const sources = (model?.sources ?? []).filter(source => !words || `${source.upstreamName} ${source.group}`.toLowerCase().includes(words));
  return <Modal open={Boolean(row)} wide title={row ? `${row.name}: every provider` : ''} description={row ? `Every provider group that lists ${row.name}, cheapest real cost first, against what ${selling} earns.` : undefined} onClose={() => { setFind(''); onClose(); }}>
    {full.isLoading ? <LoadingState shape="table" /> : full.isError ? <ErrorState error={full.error} retry={() => void full.refetch()} /> : model && <>
      {model.sources.length > FIND_FROM && <div className="pd-toolbar pd-show-all-find"><label className="search-field pd-search"><Search size={15} /><input value={find} onChange={event => setFind(event.target.value)} placeholder="Search providers" aria-label="Search providers" /></label></div>}
      <div className="data-table-wrap"><table className="data-table pd-show-all-table">
        <thead><tr><th>Provider · group</th><th className="align-right">Multiplier</th><th className="align-right">{component === 'blended' ? `Blended ${blend.input}:${blend.output}` : component === 'input' ? 'Input' : 'Output'}</th><th className="align-right">Your margin</th><th>Price from</th></tr></thead>
        <tbody>{sources.map(source => {
          const price = priceOf(source, sell, component, blend);
          const index = model.sources.indexOf(source);
          return <tr key={`${source.upstreamId}\u0000${source.group}`} className={source.serving ? 'pd-show-all-now' : undefined}>
            <td><ProviderGroupName upstreamId={source.upstreamId} upstreamName={source.upstreamName} group={source.group} to={`/admin/providers/${encodeURIComponent(source.upstreamId)}`} />{source.serving && <small className="pd-offer-now pd-block">In use</small>}</td>
            <td className="align-right mono">{multiplier(source.multiplier)}</td>
            <td className={`align-right mono${index === model.cheapest ? ' pd-text-success' : ''}${price.muted ? ' pd-muted' : ''}`} title={price.title}>{price.text}{price.note === 'per call' && <small className="pd-muted"> per call</small>}<ChargedMark source={source} /></td>
            <td className={`align-right${price.tone ? ` pd-text-${price.tone}` : ''}`}>{price.note && price.note !== 'per call' ? price.note : '—'}</td>
            <td className="pd-muted">{source.notServed ? 'not served' : compareSourceWords(source)}</td>
          </tr>;
        })}</tbody>
      </table></div>
      {!sources.length && <p className="pd-muted">No provider matches “{find}”.</p>}
    </>}
  </Modal>;
}

/** Provider model names not in your catalog, those the most provider groups list first, to map to a catalog model. */
function Unmatched({ report, onNotice }: { report: CompareView; onNotice(message: string): void }) {
  const catalog = useCatalog();
  const settings = useSettings();
  const save = useSaveSettings();
  const [choice, setChoice] = useState<Record<string, string>>({});
  if (!report.unmatched.length) return null;
  const map = (model: string) => {
    const target = choice[model.toLowerCase()];
    if (!target || !settings.data) return;
    save.mutate({ ...settings.data, mappings: { ...settings.data.mappings, [model.toLowerCase()]: target } }, {
      onSuccess: () => onNotice(`${model} now compares as ${catalog.data?.find(item => item.id === target)?.name ?? target}.`),
      onError: error => onNotice(error.message),
    });
  };
  const more = report.unmatchedTotal - report.unmatched.length;
  return <Card className="table-card pd-unmatched" id="unmatched">
    <div className="pd-card-head"><div><h2><Unlink size={14} /> Models to match ({report.unmatchedTotal})</h2><p>These provider model names are not in your catalog, so they cannot be compared yet. Pick the catalog model each one is.{more > 0 ? ` The ${report.unmatched.length} that the most providers list are shown; ${more} more come up as you match these.` : ''}</p></div></div>
    <div className="data-table-wrap"><table className="data-table">
      <thead><tr><th>Name on the panel</th><th>Offered by</th><th>Is this catalog model</th><th aria-label="Save" /></tr></thead>
      <tbody>{report.unmatched.map(item => {
        const others = item.offeredByTotal - item.offeredBy.length;
        return <tr key={item.model}>
          <td className="mono">{item.model}</td>
          <td className="pd-offered-by">{item.offeredBy.map(other => `${other.upstreamName} · ${other.group}`).join(', ')}{others > 0 ? ` and ${others} more` : ''}</td>
          <td><select className="compact-select" value={choice[item.model.toLowerCase()] ?? ''} onChange={event => setChoice(current => ({ ...current, [item.model.toLowerCase()]: event.target.value }))} aria-label={`Catalog model for ${item.model}`}>
            <option value="">Choose a model…</option>
            {catalog.data?.filter(model => item.vendor === 'unknown' || model.vendor === item.vendor).map(model => <option key={model.id} value={model.id}>{model.name} ({model.id})</option>)}
          </select></td>
          <td className="align-right"><Button variant="secondary" disabled={!choice[item.model.toLowerCase()] || save.isPending} onClick={() => map(item.model)}>Match</Button></td>
        </tr>;
      })}</tbody>
    </table></div>
  </Card>;
}

// ---------------------------------------------------------------- Price changes

/** Every multiplier and price change found, across all providers. */
export function ChangesSection() {
  const changes = useChanges();
  const upstreams = useUpstreams();
  const [provider, setProvider] = useQueryState<string>('provider', 'all');
  const [kind, setKind] = useState<'all' | 'multiplier' | 'price'>('all');
  const [direction, setDirection] = useState<'all' | 'up' | 'down'>('all');
  const [mine, setMine] = useState(false);
  if (changes.isLoading) return <><SectionBar view="changes" /><LoadingState shape="table" /></>;
  if (changes.isError) return <><SectionBar view="changes" /><ErrorState error={changes.error} retry={() => void changes.refetch()} /></>;
  const all = changes.data!;
  const rows = all.filter(change => (provider === 'all' || change.upstreamId === provider) && (kind === 'all' || change.change.kind === kind)
    && (direction === 'all' || (direction === 'up' ? change.changePct > 0 : change.changePct < 0)) && (!mine || change.affects.length > 0));
  const rises = all.filter(change => change.changePct > 0).length, silent = all.filter(change => change.silent).length;
  return <>
    <SectionBar view="changes"><span className="pd-muted pd-toolbar-note">{all.length} change{all.length === 1 ? '' : 's'} found · {rises} rise{rises === 1 ? '' : 's'}{silent ? ` · ${silent} silent` : ''}</span></SectionBar>
    <Card className="table-card">
      <Toolbar>
        <select className="compact-select" value={provider} onChange={event => setProvider(event.target.value)} aria-label="Provider"><option value="all">All providers</option>{upstreams.data?.map(upstream => <option key={upstream.id} value={upstream.id}>{upstream.name}</option>)}</select>
        <Segmented label="Kind" value={kind} onChange={setKind} options={[{ id: 'all', label: 'All' }, { id: 'multiplier', label: 'Multipliers' }, { id: 'price', label: 'Model prices' }]} />
        <Segmented label="Direction" value={direction} onChange={setDirection} options={[{ id: 'all', label: 'Rises and cuts' }, { id: 'up', label: 'Rises' }, { id: 'down', label: 'Cuts' }]} />
        <label className="pd-check"><input type="checkbox" checked={mine} onChange={event => setMine(event.target.checked)} /> Only ones that reach my groups</label>
      </Toolbar>
      <ChangesTable changes={rows} />
    </Card>
    <SourceLine>Providers change multipliers and prices without notice. Each sync is compared with the one before, and every request in their logs shows what it was charged at, so a change is dated to the first request at the new price. “Silent” means the logs show the new price while the panel’s price list still shows the old one.{all.some(change => change.average) ? ` On a marketplace, where every request can cost a different amount, only moves of ${PRICE_MOVE_PCT}% or more in a model’s 4-hour average are recorded (“4-hour average”).` : ''}</SourceLine>
  </>;
}
