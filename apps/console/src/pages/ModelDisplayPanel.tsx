import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, CalendarArrowDown, GripVertical, Pin, PinOff, Save, Search, X } from 'lucide-react';
import { ProviderIcon } from '@kineticrouter/brand-ui';
import { catalogIdentity } from '@kineticrouter/platform-config/models';
import { providerDisplayStatuses } from '@kineticrouter/platform-config/providers';
import { compareDisplay, modelDisplaySchema, reorderSubset, type DisplayUpdate, type ModelDisplay } from '@kineticrouter/portal-contract';
import { Badge, Button, Card, ErrorState, LoadingState } from '../components/Ui';
import { jsonBody, portalApi } from '../lib/api';

const path = '/admin/model-catalog/display?display=2';
type Order = 'recommended' | 'newest' | 'name';
type Draft = {
  base: ModelDisplay;
  pins: string[];
  manual: string[];
  badges: Map<string, boolean>;
  releases: Map<string, string | null>;
};
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
const ranks = (ids: string[]) => new Map(ids.map((id, i) => [id, i + 1]));
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const providerName = (id: string) => providerDisplayStatuses.find(p => p.id === id)?.label ?? id;

export function ModelDisplayPanel({ userId }: { userId: string }) {
  const client = useQueryClient();
  const key = ['admin', 'model-display', userId];
  const query = useQuery({
    queryKey: key, retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => modelDisplaySchema.parse(await portalApi(path, { signal })),
  });
  const [draft, setDraft] = useState<Draft>();
  const [search, setSearch] = useState('');
  const [provider, setProvider] = useState('');
  const [order, setOrder] = useState<Order>('recommended');
  const dragging = useRef<string | null>(null);
  const [over, setOver] = useState('');
  const save = useMutation({
    retry: false,
    mutationFn: async (input: DisplayUpdate) => modelDisplaySchema.parse(await portalApi(path, { method: 'PUT', ...jsonBody(input) })),
    onSuccess: data => {
      if (!client.getQueryState(key)) return;
      client.setQueryData(key, data);
      setDraft(undefined);
    },
  });
  async function reload() {
    const response = await query.refetch({ throwOnError: false });
    if (response.isSuccess) { setDraft(undefined); save.reset(); }
  }
  if (!query.data) return query.error ? <ErrorState error={query.error} retry={() => void reload()} /> :
    <LoadingState label="Website display" shape="table" />;

  // Keep the base revision with local edits, including across a price publication in another tab.
  const base = draft?.base ?? query.data;
  const stale = base.revision !== query.data.revision || base.catalogRevision !== query.data.catalogRevision;
  const busy = save.isPending || query.isFetching;
  const disabled = busy || stale || save.isError || query.isError;
  const rows = base.models.map(row => {
    const { name, provider } = catalogIdentity(row.id, row.platform);
    return { ...row, name, provider, pinRank: undefined };
  }).sort((a, b) => compareDisplay(a, b, 'recommended'));
  const savedOrder = rows.map(row => row.id);
  const { pins, manual, badges, releases } = draft ?? {
    pins: base.pins, manual: savedOrder, badges: new Map<string, boolean>(), releases: new Map<string, string | null>(),
  };
  const pinRanks = ranks(pins);
  const manualRanks = ranks(manual);
  const models = rows.map(row => ({
    ...row, pinRank: pinRanks.get(row.id), manualRank: manualRanks.get(row.id), isNew: badges.get(row.id) ?? !!row.newUntil,
    releaseDate: releases.has(row.id) ? releases.get(row.id) ?? undefined : row.releaseDate,
  }));
  const providers = [...new Set(models.map(m => m.provider))].sort((a, b) => providerName(a).localeCompare(providerName(b)));
  const featured = models.filter(model => model.publicPriced).sort((a, b) => compareDisplay(a, b, 'recommended')).slice(0, 4);
  const term = search.trim().toLowerCase();
  const filtered = models.filter(m => (!provider || m.provider === provider) &&
    [m.id, m.name, m.provider, providerName(m.provider)].some(s => s.toLowerCase().includes(term)))
    .sort((a, b) => compareDisplay(a, b, order));
  const reorder = !disabled && order === 'recommended';
  const pinned = filtered.filter(m => m.pinRank).map(m => m.id);
  const regular = filtered.filter(m => !m.pinRank);
  const unpinned = regular.map(m => m.id);
  // Stable ties and undated rows retain their current manual order.
  const byRelease = [...regular].sort((a, b) =>
    (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.manualRank! - b.manualRank!).map(m => m.id);
  const arranged = reorderSubset(manual, byRelease);

  function edit(next: Partial<Omit<Draft, 'base'>>) {
    if (disabled) return;
    save.reset();
    const updated = { base, pins, manual, badges, releases, ...next };
    const changed = updated.badges.size || updated.releases.size || !sameIds(updated.pins, base.pins) ||
      !sameIds(updated.manual, savedOrder);
    setDraft(changed ? updated : undefined);
  }
  function changeDate(id: string, value: string) {
    const changes = new Map(releases);
    if ((base.models.find(row => row.id === id)?.releaseDate ?? '') === value) changes.delete(id);
    else changes.set(id, value || null);
    edit({ releases: changes });
  }
  function move(id: string, position: number) {
    const isPinned = pinRanks.has(id);
    const subset = isPinned ? pinned : unpinned;
    if (!reorder || !subset.includes(id) || position < 0 || position >= subset.length) return;
    const next = subset.filter(item => item !== id);
    next.splice(position, 0, id);
    edit(isPinned ? { pins: reorderSubset(pins, next) } : { manual: reorderSubset(manual, next) });
  }
  function submit() {
    save.mutate({
      revision: base.revision, catalogRevision: base.catalogRevision, pins,
      badges: Array.from(badges, ([id, enabled]) => ({ id, enabled })),
      ...(!sameIds(manual, savedOrder) && { order: manual }),
      ...(releases.size > 0 && { releases: Array.from(releases, ([id, releaseDate]) => ({ id, releaseDate })) }),
    });
  }
  return <div className="display-panel">
    <Card className="model-summary">
      <div className="model-section-heading">
        <div><h2>Website display</h2><p>Pinned models appear first. New badges last seven days and do not affect the order.</p></div>
        <div className="model-actions">
          {(draft || save.isError || query.isError) && <Button variant="secondary" disabled={busy} onClick={() => void reload()}>Reload saved</Button>}
          <Button disabled={!draft || disabled} onClick={submit}><Save size={15} />{save.isPending ? 'Saving…' : 'Save display changes'}</Button>
        </div>
      </div>
      {(save.error || query.error) && <ErrorState error={save.error ?? query.error} />}
      {stale && <p role="alert">The catalog changed. Reload saved settings before trying again.</p>}
      {save.isSuccess && !draft && <p role="status">Display changes saved. Reload the website to see them.</p>}
      <div className="model-preview">
        <div><strong>Homepage preview</strong><Badge>Public</Badge></div>
        {featured.length ? <ol>{featured.map(model => <li key={model.id} title={model.id}>
          <ProviderIcon provider={model.provider} model={model.id} className="display-logo" />
          <span translate="no">{model.name}</span>
          {model.isNew && <Badge tone="info">New</Badge>}
        </li>)}</ol> : <p>No model prices available.</p>}
      </div>
    </Card>
    <Card className="toolbar-card display-tools">
      <div className="search-field"><Search size={15} />
        <input type="search" placeholder="Search models or providers" aria-label="Search models" value={search} onChange={e => setSearch(e.target.value)} />
      </div>
      <select className="compact-select" aria-label="Provider" value={provider} onChange={e => setProvider(e.target.value)}>
        <option value="">All providers</option>
        {providers.map(id => <option key={id} value={id} translate="no">{providerName(id)}</option>)}
      </select>
      <select className="compact-select" aria-label="Sort by" value={order} onChange={e => setOrder(e.target.value as Order)}>
        <option value="recommended">Recommended</option><option value="newest">Newly added</option><option value="name">Name A–Z</option>
      </select>
      <Button variant="secondary" disabled={disabled || sameIds(manual, arranged)}
        title="Arrange unpinned models in this view, newest first" onClick={() => {
          edit({ manual: arranged });
          setOrder('recommended');
        }}><CalendarArrowDown size={15} />Arrange by release date</Button>
      <span className="model-count">{filtered.length} models</span>
    </Card>
    <Card className="table-card">
      <p className="display-hint">{order !== 'recommended' ? 'Switch to Recommended to move models.' :
        provider || term ? 'Only matching models will move. Other models keep their places.' :
          'Drag models or use the arrows to change the website order.'}</p>
      {filtered.length ? <div className="data-table-wrap"><table className="data-table display-table">
        <thead><tr><th>Model</th><th>Visibility</th><th>Date added</th><th>Release date</th><th>New</th><th>Order</th></tr></thead>
        <tbody>{filtered.map((model, position) => {
          const { id, pinRank, isNew } = model;
          const subset = pinRank ? pinned : unpinned;
          const index = pinRank ? position : position - pinned.length;
          const movable = reorder && subset.length > 1;
          const canDrop = () => movable && dragging.current && subset.includes(dragging.current);
          return <tr key={id} data-pinned={!!pinRank || undefined} data-over={over === id || undefined}
            onDragOver={event => {
              if (!canDrop()) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setOver(id);
            }}
            onDrop={event => {
              if (canDrop() && dragging.current) { event.preventDefault(); move(dragging.current, index); }
              dragging.current = null; setOver('');
            }}>
            <td><div className="display-model">
              <ProviderIcon className="display-logo" provider={model.provider} model={id} />
              <div><strong translate="no">{id}</strong><small translate="no">{providerName(model.provider)}</small></div>
            </div></td>
            <td><Badge tone={model.public ? 'success' : 'neutral'}>{model.public ? 'Public' : 'Restricted'}</Badge></td>
            <td><span className="display-mobile-label">Date added</span>{model.addedAt ? date.format(new Date(model.addedAt)) : '—'}</td>
            <td><span className="display-mobile-label">Release date</span>
              <div className="display-date">
                <input type="date" aria-label={`Release date for ${id}`} disabled={disabled} max="9999-12-31"
                  value={model.releaseDate ?? ''} onChange={event => {
                    if (event.target.validity.valid) changeDate(id, event.target.value);
                  }} />
                {model.releaseDate && <button className="icon-button" aria-label={`Clear release date for ${id}`}
                  disabled={disabled} onClick={() => changeDate(id, '')}><X size={14} /></button>}
              </div>
            </td>
            <td><Button variant={isNew ? 'secondary' : 'ghost'} disabled={disabled} className="display-mark"
              aria-pressed={isNew} aria-label={isNew ? `Clear New badge for ${id}` : `Mark ${id} as new`} onClick={() => {
                const changes = new Map(badges);
                if (changes.has(id)) changes.delete(id);
                else changes.set(id, !isNew);
                edit({ badges: changes });
              }}>{isNew ? <><span>New</span><X size={13} /></> : 'Mark as new'}</Button></td>
            <td><div className="display-order">
              {order === 'recommended' && <>
                <span className="display-position">{position + 1}</span>
                <button className="icon-button" disabled={!movable || index === 0} aria-label={`Move ${id} up`} onClick={() => move(id, index - 1)}><ArrowUp size={15} /></button>
                <button className="icon-button" disabled={!movable || index === subset.length - 1} aria-label={`Move ${id} down`} onClick={() => move(id, index + 1)}><ArrowDown size={15} /></button>
              </>}
              <button className="icon-button display-pin" aria-label={pinRank ? `Unpin ${id}` : `Pin ${id}`}
                title={pinRank ? 'Unpin' : 'Pin'} aria-pressed={!!pinRank} disabled={disabled}
                onClick={() => edit({ pins: pinRank ? pins.filter(pin => pin !== id) : [...pins, id] })}>
                {pinRank ? <PinOff size={16} /> : <Pin size={16} />}
              </button>
              {order === 'recommended' && <span className="display-grip" draggable={movable} title="Drag to reorder" onDragStart={event => {
                event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', id); dragging.current = id;
              }} onDragEnd={() => { dragging.current = null; setOver(''); }}><GripVertical size={16} /></span>}
            </div></td>
          </tr>;
        })}</tbody>
      </table></div> : <p className="models-empty">No matching models.</p>}
    </Card>
  </div>;
}
