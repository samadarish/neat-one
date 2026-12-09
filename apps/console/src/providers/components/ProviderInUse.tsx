import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { KeyRound, LoaderCircle, ScrollText, SearchCheck, Server, Trash2 } from 'lucide-react';
import type { Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Ui';
import { errorDetails } from '../lib/changes';
import { changesApi, errorCode } from '../lib/upstreams';

/** Something this dashboard made at a provider, which must go before the provider can be deleted (section 8). */
export type InUseItem = { kind: 'key' | 'account' | 'leftover' | 'change'; id: string; name: string };

/** The in-use list from a 409 PROVIDER_IN_USE's details, or from Check again's reply (a list, or `{ items }`). Read defensively. */
export function inUseItems(value: unknown): InUseItem[] {
  const list = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items) ? (value as { items: unknown[] }).items : [];
  return list.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const { kind, id, name } = entry as Record<string, unknown>;
    const known = kind === 'key' || kind === 'account' || kind === 'leftover' || kind === 'change' ? kind : 'change';
    return typeof id === 'string' || typeof name === 'string' ? [{ kind: known, id: String(id ?? name), name: String(name ?? id) }] : [];
  });
}

/** Whether an error is the server refusing to delete a provider that still has things this dashboard made. */
export const providerInUse = (error: unknown) => errorCode(error) === 'PROVIDER_IN_USE';
export const inUseOf = (error: unknown) => inUseItems(errorDetails(error)?.items);

const kindText: Record<InUseItem['kind'], string> = { key: 'Key on the panel', account: 'Account on your Sub2API', leftover: 'Temporary key left over', change: 'Change that can still be undone' };
const kindIcon = { key: KeyRound, account: Server, leftover: KeyRound, change: ScrollText };

/**
 * A provider that still has keys or accounts this dashboard made cannot be
 * deleted (section 8): forgetting it would leave keys the dashboard can no
 * longer delete, and accounts serving customers with no cost or health shown.
 * Clean up first opens its changes; Check again reads each made item fresh
 * (removed by hand counts as removed), and when nothing is left, Delete works.
 */
export function ProviderInUseDialog({ upstream, items, deleting, onDelete, onClose }: { upstream?: Upstream; items: InUseItem[]; deleting: boolean; onDelete(): void; onClose(): void }) {
  const [list, setList] = useState(items);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string>();
  const [checked, setChecked] = useState(false);
  useEffect(() => { setList(items); setChecked(false); setError(undefined); }, [upstream?.id, items]);
  if (!upstream) return <Modal open={false} title="" onClose={onClose} />;
  const check = async () => {
    setChecking(true); setError(undefined);
    try { setList(inUseItems(await changesApi.madeCheck(upstream.id))); setChecked(true); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'The check could not run.'); }
    finally { setChecking(false); }
  };
  const clear = checked && !list.length;
  return <Modal open title={clear ? `Delete ${upstream.name}?` : `${upstream.name} is still in use`} description={clear ? 'Nothing this dashboard made is left there. Its stored sign-in, groups and prices are removed from the dashboard; its change log entries stay.' : 'This dashboard made keys or accounts there that still exist. Deleting the provider now would leave keys it could no longer delete, and accounts serving your customers with no cost or health shown.'}
    onClose={onClose} dismissDisabled={checking || deleting}
    footer={<>
      <button className="button button-secondary" onClick={onClose} disabled={checking || deleting}>Cancel</button>
      {clear
        ? <Button variant="danger" onClick={onDelete} disabled={deleting}><Trash2 size={14} /> {deleting ? 'Deleting…' : 'Delete provider'}</Button>
        : <Button variant="secondary" onClick={() => void check()} disabled={checking}>{checking ? <LoaderCircle size={14} className="spin" /> : <SearchCheck size={14} />} {checking ? 'Checking…' : 'Check again'}</Button>}
    </>}>
    <div className="pd-form">
      {list.length > 0 && <ul className="pd-in-use">{list.map(item => {
        const Icon = kindIcon[item.kind];
        return <li key={`${item.kind}\u0000${item.id}`}><Icon size={14} /><span><strong>{item.name}</strong><small className="pd-muted pd-block">{kindText[item.kind]}</small></span></li>;
      })}</ul>}
      {!clear && <p className="pd-hint"><Link className="pd-link" to={`/admin/providers/log?provider=${encodeURIComponent(upstream.id)}`} onClick={onClose}>Clean up first</Link>: its changes in the change log, each undone with its own preview. If you removed them by hand on the panel or in Sub2API, press Check again.</p>}
      {checked && list.length > 0 && <p className="pd-hint">Read again just now: these still exist.</p>}
      {error && <p className="pd-form-error" role="alert">{error}</p>}
    </div>
  </Modal>;
}
