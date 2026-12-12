import { useEffect, useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { MAX_REMOVE_ACCOUNTS, type ChangeRequest, type OwnAccount } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { Button } from '../../components/Ui';
import { ProviderGroupName, Switch, WritesOffNote } from './Layout';
import { TrialNote } from './ChangeSteps';
import { FlowOutcome, FlowPreview, type FollowUp } from './ChangeRun';
import { FollowUpModal, appliedNotice } from './UndoModal';
import type { Notify } from './Toast';
import { SendProgress } from './SendProgress';
import { useChangeFlow } from '../lib/changes';
import { useDashboardMode, useOwn } from '../lib/upstreams';

/** The paused accounts of your Sub2API: they get no requests, so deleting them changes nothing customers see. */
export const pausedAccounts = (accounts: OwnAccount[]) => accounts.filter(account => account.schedulable === false);

/**
 * Deletes paused accounts from your Sub2API (asked for on 12 Dec 2026), with
 * the keys this dashboard made for them on the providers' panels. One switch
 * per account in the right-most column: on for accounts made here, off for
 * ones made in Sub2API (their key may still be used elsewhere). At most 20 at
 * a time, previewed first, logged; a delete cannot be undone.
 */
export function RemoveAccountsModal({ open, accounts, onClose, onNotice }: { open: boolean; accounts: OwnAccount[]; onClose(): void; onNotice: Notify }) {
  const mode = useDashboardMode();
  const own = useOwn().data;
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [followUp, setFollowUp] = useState<FollowUp>();
  const listed = accounts.map(account => account.id).join(',');
  const ids = accounts.filter(account => chosen.has(account.id)).map(account => account.id);
  const sent = ids.slice(0, MAX_REMOVE_ACCOUNTS);
  const key = sent.join(',');
  const request = useMemo<ChangeRequest | null>(() => sent.length ? { kind: 'remove_accounts', accountIds: sent } : null, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const flow = useChangeFlow(request, change => { appliedNotice(change, onNotice); onClose(); });
  const busy = flow.tracked.busy;
  // Opened again (or the list changed): the accounts made here start switched on.
  useEffect(() => { if (open) { setChosen(new Set(accounts.filter(account => account.madeHere).map(account => account.id))); setFollowUp(undefined); flow.restart(); } }, [open, listed]); // eslint-disable-line react-hooks/exhaustive-deps
  // Deleting is a change of who serves a model (UPSTREAMS_WRITE_KINDS); simple mode does not stop it.
  const off = mode.offFor('model_routing');

  if (!open) return <Modal open={false} title="" onClose={onClose} />;
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  const groupName = (id: string) => own?.groups.find(group => group.id === id)?.name ?? id;
  const toggle = (id: string, on: boolean) => setChosen(current => { const next = new Set(current); if (on) next.add(id); else next.delete(id); return next; });
  return <Modal open wide title="Delete paused accounts" description="Paused accounts get no requests. Deleting one also deletes the key this dashboard made for it on the provider’s panel. A delete cannot be undone."
    onClose={onClose} dismissDisabled={busy}
    footer={flow.outcome ? <button className="button button-secondary" onClick={onClose}>Close</button> : <>
      <SendProgress tracking={flow.tracked} />
      <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
      <Button variant="danger" onClick={flow.apply} disabled={!flow.ready || Boolean(off)} title={off}><Trash2 size={14} /> {busy ? 'Deleting…' : sent.length ? `Delete ${sent.length}` : 'Delete'}</Button>
    </>}>
    <div className="pd-form">
      {flow.outcome ? <FlowOutcome flow={flow} onFollowUp={setFollowUp} /> : <>
        <div className="data-table-wrap"><table className="data-table pd-remove-table">
          <thead><tr><th>Account</th><th>Provider</th><th>In your groups</th><th className="align-right">Requests · 7 days</th><th className="align-right">Delete</th></tr></thead>
          <tbody>{accounts.map(account => <tr key={account.id}>
            <td><span className="mono">{account.name}</span>
              <small className="pd-muted pd-block">{account.madeHere ? <>made here · key {account.madeHere.keyName}</> : 'made in Sub2API: its key stays on the provider’s panel'}</small></td>
            <td>{account.match.upstreamId && account.match.upstreamName ? <ProviderGroupName upstreamId={account.match.upstreamId} upstreamName={account.match.upstreamName} group={account.match.group} size={16} /> : <span className="pd-muted">Not in this dashboard</span>}</td>
            <td>{account.groupIds.map(id => <span key={id} className="pd-group pd-group-space">{groupName(id)}</span>)}</td>
            <td className="align-right mono">{account.requests.toLocaleString('en-US')}</td>
            <td className="align-right"><Switch checked={chosen.has(account.id)} onChange={on => toggle(account.id, on)} label={`Delete ${account.name}`} disabled={busy} /></td>
          </tr>)}</tbody>
        </table></div>
        {ids.length > MAX_REMOVE_ACCOUNTS && <p className="pd-hint">The first {MAX_REMOVE_ACCOUNTS} switched on are deleted now; run it again for the other {ids.length - MAX_REMOVE_ACCOUNTS}.</p>}
        {!sent.length ? <p className="pd-hint">Switch on the accounts to delete.</p> : <FlowPreview flow={flow} verb="Delete" />}
      </>}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>
  </Modal>;
}
