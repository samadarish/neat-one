import { useEffect, useState } from 'react';
import { Plus, RotateCcw, Trash2 } from 'lucide-react';
import { routingInputSchema, type OwnGroup, type OwnPlatform } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { useSetRouting } from '../lib/upstreams';
import { multiplier } from '../lib/format';

type Row = { upstreamId: string; group: string; share: string };

/** Which provider groups serve one of your groups, and each one's share of its traffic. */
export function RoutingModal({ group, platform, onClose, onSaved }: { group?: OwnGroup; platform?: OwnPlatform; onClose(): void; onSaved(message: string): void }) {
  const save = useSetRouting();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!group) return;
    setRows(group.routing.sources.length
      ? group.routing.sources.map(source => ({ upstreamId: source.upstreamId, group: source.group, share: String(source.share) }))
      : [{ upstreamId: platform?.providers[0]?.upstreamId ?? '', group: '', share: '100' }]);
    setError(undefined); save.reset();
  }, [group?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const providers = platform?.providers ?? [];
  const groupsOf = (upstreamId: string) => providers.find(provider => provider.upstreamId === upstreamId)?.groups ?? [];
  const setRow = (index: number, patch: Partial<Row>) => setRows(current => current.map((row, at) => at === index ? { ...row, ...patch } : row));
  const total = rows.reduce((sum, row) => sum + (Number(row.share) || 0), 0);
  // Auto routing leaves out traffic through accounts that match no provider; it is shown, not hidden.
  const unknown = group?.routing.mode === 'auto' ? group.routing.unknownShare : 0;
  const accounts = platform?.accounts.filter(account => group && account.groupIds.includes(group.id)) ?? [];

  const submit = async () => {
    const parsed = routingInputSchema.safeParse({ sources: rows.map(row => ({ upstreamId: row.upstreamId, group: row.group, share: Number(row.share) || 0 })) });
    if (!parsed.success) { setError(parsed.error.issues[0]?.message); return; }
    try { await save.mutateAsync({ groupId: group!.id, input: parsed.data }); onSaved(`${group!.name} now uses the routing you set.`); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Routing could not be saved.'); }
  };
  const reset = async () => {
    try { await save.mutateAsync({ groupId: group!.id, input: null }); onSaved(`${group!.name} is back to routing found from its accounts.`); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Routing could not be reset.'); }
  };

  return <Modal open={Boolean(group)} wide title={group ? `Who serves ${group.name}` : ''} description="The provider groups this group’s requests go to, and each one’s share. Costs are weighted by these shares." onClose={onClose}
    footer={<>
      {group?.routing.mode === 'manual' && <button className="button button-secondary pd-footer-start" onClick={reset} disabled={save.isPending}><RotateCcw size={14} /> Back to auto</button>}
      <button className="button button-secondary" onClick={onClose}>Cancel</button>
      <button className="button button-primary" onClick={submit} disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save routing'}</button>
    </>}>
    {group && <div className="pd-form pd-routing">
      <div className="info-banner inline"><div>
        <strong>{group.routing.mode === 'auto' ? 'Found automatically' : 'Set by hand'}: {group.routing.detail}</strong>
        <span>Auto routing follows your Sub2API: each upstream account in this group, matched to a provider by its address, weighted by the requests it served. Set it by hand when you plan to move traffic.</span>
      </div></div>
      {accounts.length > 0 && <table className="pd-mini-table">
        <thead><tr><th>Account</th><th>Provider · group</th><th className="align-right">Requests (7 days)</th></tr></thead>
        <tbody>{accounts.map(account => <tr key={account.id}>
          <td className="mono">{account.name}</td>
          <td>{account.match.upstreamName ? <>{account.match.upstreamName} · {account.match.group ?? <span className="pd-text-warning">group not chosen</span>}</> : <span className="pd-muted">{account.match.reason}</span>}</td>
          <td className="align-right mono">{account.requests.toLocaleString('en-US')}</td>
        </tr>)}</tbody>
      </table>}
      <table className="pd-topups-table">
        <thead><tr><th>Provider</th><th>Provider group</th><th className="align-right">Share</th><th aria-label="Remove" /></tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>
          <td><select className="field-select" value={row.upstreamId} onChange={event => setRow(index, { upstreamId: event.target.value, group: '' })} aria-label="Provider">
            <option value="">Choose…</option>{providers.map(provider => <option key={provider.upstreamId} value={provider.upstreamId}>{provider.upstreamName}</option>)}
          </select></td>
          <td><select className="field-select" value={row.group} onChange={event => setRow(index, { group: event.target.value })} aria-label="Provider group" disabled={!row.upstreamId}>
            <option value="">Choose…</option>{groupsOf(row.upstreamId).map(item => <option key={item.name} value={item.name}>{item.name} {multiplier(item.multiplier)}</option>)}
          </select></td>
          <td><div className="pd-amount pd-share"><input className="field-input" value={row.share} onChange={event => setRow(index, { share: event.target.value.replace(/[^\d.]/g, '') })} inputMode="decimal" aria-label="Share of traffic" /><span className="pd-amount-unit">%</span></div></td>
          <td><button className="icon-button" aria-label="Remove this source" disabled={rows.length === 1} onClick={() => setRows(current => current.filter((_, at) => at !== index))}><Trash2 size={15} /></button></td>
        </tr>)}</tbody>
      </table>
      <div className="pd-topups-foot">
        <button className="button button-secondary" onClick={() => setRows(current => [...current, { upstreamId: '', group: '', share: '0' }])}><Plus size={14} /> Add a source</button>
        <span className={`pd-topup-result${Math.abs(total + unknown - 100) > 0.5 ? ' pd-text-warning' : ''}`}>
          Total {total.toLocaleString('en-US', { maximumFractionDigits: 1 })}%{unknown > 0 && ` + ${unknown}% through accounts with no known provider`}
          {Math.abs(total + unknown - 100) > 0.5 ? ' (saved shares are scaled to 100%)' : ''}
        </span>
      </div>
      {error && <p className="pd-form-error" role="alert">{error}</p>}
    </div>}
  </Modal>;
}
