import { useState } from 'react';
import { ChevronDown, Layers3, RefreshCw, Search } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { catalogReviewSchema, componentNames, priceTestResultSchema, rateUnit, type PriceCheck, type ReviewedModel } from '@kineticrouter/portal-contract';
import { Badge, Button, Card, ErrorState, LoadingState } from '../components/Ui';
import { CatalogRates } from '../components/CatalogRates';
import { jsonBody, portalApi } from '../lib/api';
import { usePlaygroundKeys } from '../lib/playground-queries';
import './catalog-panel.css';

const reviewKey = (id?: string) => ['admin', 'model-catalog', id];
const path = '/admin/model-catalog';
export function useCatalogReview(id?: string) {
  return useQuery({
    queryKey: reviewKey(id), enabled: Boolean(id),
    queryFn: async ({ signal }) => catalogReviewSchema.parse(await portalApi(path, { signal }, 90_000)),
    gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false,
  });
}

const checkLabels = { unavailable: 'No rate to check', unverified: 'No comparable usage', verified: 'Matches usage', mismatch: 'Usage differs' };
function Verification({ check }: { check: PriceCheck }) {
  return <span data-check={check.status}>{checkLabels[check.status]}{check.components.length > 0 && ' · ' + check.components.map(key => componentNames[key]).join(', ')}
    {check.observedAt && ' · ' + new Date(check.observedAt).toLocaleString()}</span>;
}

function TestPrice({ groupId, model, close }: { groupId: string; model: ReviewedModel; close(): void }) {
  const keys = usePlaygroundKeys(true);
  const choices = keys.data?.pages.flatMap(page => page.items).filter(key => key.groupId === groupId) ?? [];
  const [apiKeyId, select] = useState('');
  const test = useMutation({
    retry: false,
    mutationFn: async () => priceTestResultSchema.parse(await portalApi(path + '/test', {
      method: 'POST', ...jsonBody({ apiKeyId, groupId, model: model.id, platform: model.platform, confirmed: true }),
    }, 90_000)),
  });
  return <div className="catalog-test">
    <p>Send one paid request to {model.id} using your key, with up to 16 output tokens. Check Usage before repeating a test if the result is missing.</p>
    <select aria-label="Your key for the paid test" disabled={!test.isIdle} value={apiKeyId} onChange={e => select(e.target.value)}>
      <option value="">Choose your key for this group</option>
      {choices.map(k => <option key={k.id} value={k.id}>{k.name}</option>)}
    </select>
    {keys.hasNextPage && <Button variant="ghost" disabled={keys.isFetchingNextPage} onClick={() => void keys.fetchNextPage()}>Load more keys</Button>}
    {keys.error && <ErrorState error={keys.error} />}
    {!choices.length && !keys.hasNextPage && keys.isSuccess && <p>No active key in this group.</p>}
    <Button disabled={!test.isIdle || !choices.some(k => k.id === apiKeyId)} onClick={() => test.mutate()}>{test.isPending ? 'Testing…' : 'Confirm paid test'}</Button>
    <Button variant="ghost" disabled={test.isPending} onClick={close}>Close</Button>
    {test.error && <ErrorState error={test.error} />}
    {test.data && <div role="status">
      <p>Test result · <Verification check={test.data} /></p>
      {test.data.charged !== undefined && <p>Charged {test.data.charged} credits</p>}
      {test.data.observed && Object.keys(test.data.observed).length > 0 && <>
        <p>Estimated from this request</p>
        <CatalogRates offer={{ ...model, tiers: [{ rates: test.data.observed, label: '', min: null, max: null }], conditions: [] }} />
      </>}
    </div>}
  </div>;
}

export function CatalogPanel({ review, userId }: { review: ReturnType<typeof useCatalogReview>; userId?: string }) {
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [test, setTest] = useState<{ group: string; id: string }>();
  const refresh = useMutation({
    retry: false,
    mutationFn: async (revision: number) => catalogReviewSchema.parse(await portalApi(path + '/refresh', { method: 'POST', ...jsonBody({ revision }) }, 90_000)),
    onSuccess: data => {
      if (!client.getQueryState(reviewKey(userId))) return;
      client.setQueryData(reviewKey(userId), data);
      for (const queryKey of [['api-key-group-models'], ['playground', 'prices'], ['model-catalog'], ['admin', 'model-display', userId]]) void client.invalidateQueries({ queryKey });
    },
  });
  const catalog = review.data;
  if (!catalog) return review.isLoading ? <LoadingState label="Checking models and prices" shape="form" /> : <ErrorState error={review.error} retry={() => void review.refetch()} />;
  const term = search.trim().toLowerCase();
  const groups = catalog.groups.map(g => ({ ...g, models: g.models.filter(m =>
    (!filter || (filter === 'waiting' ? !m.ready : filter === 'unknown' ? m.source === 'unknown' : m.check.status === filter)) &&
    [m.id, g.name, m.platform].some(value => value.toLowerCase().includes(term))) }));
  const filtering = !!(filter || term);
  const total = new Set(groups.flatMap(group => group.models.map(m => m.id))).size;
  return <div className="catalog-panel">
    <Card className="model-summary">
      <div className="model-section-heading">
        <div>
          <h2>Models and prices</h2>
          <p>{catalog.publishedAt ? 'Published ' + new Date(catalog.publishedAt).toLocaleString() : 'No prices published yet'}</p>
        </div>
        <Button disabled={review.isFetching || refresh.isPending || !!test} onClick={() => refresh.mutate(catalog.revision)}>
          <RefreshCw size={15} className={refresh.isPending ? 'spin' : undefined} />
          {refresh.isPending ? 'Refreshing…' : 'Refresh models and prices'}
        </Button>
      </div>
      {catalog.changes.length ? <details className="catalog-diff">
        <summary>Unpublished changes ({catalog.changes.length}) · Refresh to update the website</summary>
        <ul>{catalog.changes.map((change, i) => <li key={i}>{change}</li>)}</ul>
      </details> : <p role="status" className="catalog-ok">{refresh.isSuccess ? 'Models and prices refreshed.' : 'No pending changes.'}</p>}
      {catalog.warnings.map(w => <p role="alert" key={w}>{w}</p>)}
      {refresh.error && <ErrorState error={refresh.error} retry={() => { refresh.reset(); void review.refetch(); }} />}
      {review.error && <ErrorState error={review.error} retry={() => void review.refetch()} />}
    </Card>
    <Card className="toolbar-card">
      <div className="search-field"><Search size={15} /><input type="search" value={search} disabled={!!test}
        onChange={e => setSearch(e.target.value)} aria-label="Filter prices" placeholder="Filter by group or model" /></div>
      <select aria-label="Filter by status" className="compact-select" value={filter} disabled={!!test} onChange={e => setFilter(e.target.value)}>
        <option value="">All statuses</option><option value="waiting">Waiting for route</option>
        <option value="unknown">No price source</option><option value="mismatch">Usage differs</option>
        <option value="verified">Matches usage</option><option value="unverified">No comparable usage</option>
        <option value="unavailable">No rate to check</option>
      </select>
      <span className="model-count">{total} models</span>
    </Card>
    <Card className="table-card">
      {groups.filter(g => !filtering || g.models.length).map(g => <details className="catalog-group" key={g.id}
        open={filtering || undefined}>
        <summary onClick={event => { if (test?.group === g.id) event.preventDefault(); }}>
          <Layers3 size={17} /><strong translate="no">{g.name}</strong>
          <Badge tone="info">{g.multiplier}×</Badge>
          <Badge>{g.public ? 'Public' : 'Restricted'}</Badge>
          <span className="model-count">{g.models.length} models</span><ChevronDown size={16} />
        </summary>
        <div className="catalog-offers">
          {g.models.map(model => {
            const id = JSON.stringify([g.id, model.platform, model.id]);
            const first = model.tiers[0]?.rates;
            return <details key={id} className="catalog-entry">
              <summary onClick={event => { if (test?.id === id) event.preventDefault(); }}>
                <span><strong translate="no">{model.id}</strong><small>{model.ready ? model.platform : 'Waiting for route'} · {model.source === 'unknown' ? 'No price source' : model.source}{first && <> · {rateUnit(model.mode)}</>}</small></span>
                <span className="model-rate">{!first ? 'Price unavailable' : model.mode === 'token' ?
                  <><span>Input</span> {first.input ?? '—'} <span>Output</span> {first.output ?? '—'}</> : first.perRequest ?? '—'}</span>
                <span data-check={model.check.status}>{checkLabels[model.check.status]}</span>
                <ChevronDown size={15} />
              </summary>
              <div className="catalog-details">
                <div><Verification check={model.check} />
                  {model.ready && model.chat && model.mode === 'token' && test?.id !== id && <Button variant="secondary" disabled={!!test || refresh.isPending} onClick={() => setTest({ group: g.id, id })}>Test price</Button>}
                </div>
                <div><CatalogRates offer={model} /></div>
                {test?.id === id && <TestPrice groupId={g.id} model={model} close={() => setTest(undefined)} />}
              </div>
            </details>;
          })}
        </div>
      </details>)}
      {!groups.some(g => g.models.length) && <p className="models-empty">No matching prices.</p>}
    </Card>
  </div>;
}
