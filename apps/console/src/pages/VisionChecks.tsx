import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { visionPanelSchema, visionTargetId, type VisionPanel } from '@kineticrouter/portal-contract';
import { Button, Card, ErrorState, LoadingState } from '../components/Ui';
import { jsonBody, portalApi } from '../lib/api';
import { usePlaygroundKeys } from '../lib/playground-queries';

const path = '/admin/model-catalog/vision';
const statusLabels = {
  queued: 'Queued', running: 'Testing…', skipped: 'Skipped', supported: 'Vision confirmed',
  unsupported: 'Images unsupported', inconclusive: 'Inconclusive',
};

export function VisionChecks({ userId, revision }: { userId: string; revision?: number }) {
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const queryKey = ['admin', 'vision', userId, revision];
  const status = useQuery({
    queryKey, retry: false, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => visionPanelSchema.parse(await portalApi(path, { signal })),
    refetchInterval: query => query.state.data?.busy ? 2500 : false,
  });
  const saved = status.data;
  const keys = usePlaygroundKeys(true);
  const choices = keys.data?.pages.flatMap(page => page.items) ?? [];
  const [selection, change] = useState<Record<string, string>>({});
  const [picked, pick] = useState<Set<string>>();
  const missingKey = saved?.groups.some(g => g.apiKeyId && !choices.some(k => k.id === g.apiKeyId && k.groupId === g.id));
  useEffect(() => {
    if (missingKey && keys.hasNextPage && !keys.isFetching && !keys.isError) void keys.fetchNextPage();
  }, [keys, missingKey]);

  const action = useMutation({
    retry: false,
    mutationFn: async ({ name, body }: { name: 'preview' | 'start'; body: object }) =>
      visionPanelSchema.parse(await portalApi(path + '/' + name, { method: 'POST', ...jsonBody(body) }, 90_000)),
    onSuccess: (panel: VisionPanel, { name }) => {
      if (!client.getQueryState(queryKey)) return;
      client.setQueryData(queryKey, panel);
      change({});
      if (name === 'start') pick(undefined);
    },
    // A lost confirmation response must never cause a second send.
    onError: () => { void status.refetch(); },
  });

  if (status.error) return <ErrorState error={status.error} retry={() => void status.refetch()} />;
  if (!saved || keys.isPending) return <LoadingState label="Checking Vision support" shape="form" />;
  if (keys.error) return <ErrorState error={keys.error} retry={() => void keys.refetch()} />;

  const { batch, groups, busy } = saved;
  const chosen = (g: VisionPanel['groups'][number]) => {
    const id = selection[g.id] ?? g.apiKeyId;
    return choices.some(k => k.id === id && k.groupId === g.id) ? id : undefined;
  };
  const selectedKeys = groups.flatMap(g => {
    const apiKeyId = chosen(g);
    return apiKeyId ? [{ groupId: g.id, apiKeyId }] : [];
  });
  const routes = groups.flatMap(group => group.models.map(model => ({ ...model, groupId: group.id })));
  const unverified = routes.filter(route => route.previous === undefined);
  const active = batch?.phase === 'running';
  const checked = active ? new Set(batch.items.map(visionTargetId)) : picked ?? new Set(unverified.map(visionTargetId));
  const targets = routes.filter(route => checked.has(visionTargetId(route)));
  const requests = batch?.items.filter(item => item.status === 'queued').length ?? 0;
  const skipped = batch?.items.filter(item => item.status === 'skipped').length ?? 0;
  const reviewing = batch?.phase === 'preview' && batch.revision === saved.revision &&
    batch.items.length === targets.length && batch.items.every(item => checked.has(visionTargetId(item))) &&
    groups.every(g => chosen(g) === g.apiKeyId);
  const disabled = busy || action.isPending || keys.isFetchingNextPage;
  const term = search.trim().toLowerCase();
  const filtered = groups.map(g => ({ ...g, models: g.models.filter(m =>
    [m.model, g.name, m.platform].some(value => value.toLowerCase().includes(term))) })).filter(g => g.models.length);
  return <div className="vision-body">
    <Card className="model-summary">
    <h2>Test Vision support</h2>
    <p>Choose one of your active keys per group. We remember your selections and skip groups without a matching key.</p>
    </Card>
    {routes.length ? <>
      <Card className="toolbar-card vision-actions">
        <div className="search-field"><Search size={15} /><input type="search" aria-label="Search models" placeholder="Filter by group or model" value={search} onChange={e => setSearch(e.target.value)} /></div>
        <Button variant="secondary" disabled={disabled} onClick={() => pick(undefined)}>Unverified only ({unverified.length})</Button>
        <Button variant="secondary" disabled={disabled} onClick={() => pick(new Set(routes.map(visionTargetId)))}>All models ({routes.length})</Button>
        <Button variant="ghost" disabled={disabled || !targets.length} onClick={() => pick(new Set())}>Clear selection</Button>
        <span aria-live="polite">{targets.length} / {routes.length} selected</span>
      </Card>
      <Card className="table-card vision-keys">
        {!filtered.length && <p className="models-empty">No matching models.</p>}
        {filtered.map(group => {
          const matches = choices.filter(key => key.groupId === group.id);
          return <section key={group.id}>
            <div className="vision-group">
              <strong translate="no">{group.name} · {group.models.length}</strong>
              <select aria-label={group.name} value={chosen(group) ?? ''} disabled={disabled || !matches.length}
                onChange={e => change({ ...selection, [group.id]: e.target.value })}>
                <option value="">{matches.length ? 'Skip this group' : 'No matching key'}</option>
                {matches.map(k => <option value={k.id} key={k.id}>{k.name}</option>)}
              </select>
            </div>
            {group.models.map(model => {
              const id = visionTargetId({ ...model, groupId: group.id });
              const result = model.previous === undefined ? undefined : model.previous ? 'supported' : 'unsupported';
              return <label key={id}>
                <input type="checkbox" checked={checked.has(id)} disabled={disabled} onChange={event => {
                  const next = new Set(checked);
                  if (event.target.checked) next.add(id);
                  else next.delete(id);
                  pick(next);
                }} />
                <span translate="no">{model.model} <small>· {model.platform}</small></span>
                <span data-check={result}>{result ? statusLabels[result] : 'Unverified'}</span>
              </label>;
            })}
          </section>;
        })}
      </Card>
    </> : <p>No published chat models</p>}
    <div className="vision-footer">
    {keys.hasNextPage && <Button variant="ghost" disabled={disabled} onClick={() => void keys.fetchNextPage()}>Load more keys</Button>}
    {routes.length > 0 && !busy && <Button variant="secondary" disabled={disabled || !targets.length} onClick={() => action.mutate({
      name: 'preview', body: { revision: saved.revision, keys: selectedKeys, targets },
    })}>{action.isPending && action.variables.name === 'preview' ? 'Checking…' : 'Save keys and review requests'}</Button>}
    </div>
    {busy && !active && <p role="status">Another admin is testing Vision models.</p>}
    {batch && (reviewing || batch.phase !== 'preview') && <Card className="vision-batch">
      <p role="status">{reviewing ? 'Paid requests' : active ? 'Testing in the background' : 'Last Vision check'}
        {' · '}{reviewing ? requests : batch.items.filter(item => item.status !== 'queued' && item.status !== 'running').length + ' / ' + batch.items.length}
        {' · '}{skipped} skipped</p>
      <ul>{batch.items.map((item, i) => <li key={i}>
        <span translate="no">{groups.find(g => g.id === item.groupId)?.name ?? item.groupId} · {item.model} · {item.platform}</span>
        <span data-check={item.status}>{statusLabels[item.status]}</span>
      </li>)}</ul>
      {reviewing && requests > 0 && <>
        <p>Each request sends a small test image and can cost credits. Confirmed badges appear automatically. Prices stay unchanged.</p>
        <Button disabled={disabled || action.isError} onClick={() => action.mutate({
          name: 'start', body: { batchId: batch.id, requests, confirmed: true },
        })}>{action.isPending && action.variables.name === 'start' ? 'Starting…' : 'Confirm paid tests'} ({requests})</Button>
      </>}
      {batch.items.some(item => item.status === 'inconclusive') && <p>Check Usage before repeating an inconclusive test. It may have used credits.</p>}
    </Card>}
    {action.error && <ErrorState error={action.error} />}
  </div>;
}
