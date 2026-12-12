import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Route } from 'lucide-react';
import { MAX_ROUTE_ACCOUNTS, type ChangeRequest, type OwnAccount, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { WritesOffNote } from './Layout';
import { TrialNote } from './ChangeSteps';
import { FlowOutcome, FlowPreview, type FollowUp } from './ChangeRun';
import { FollowUpModal, appliedNotice } from './UndoModal';
import type { Notify } from './Toast';
import { useChangeFlow } from '../lib/changes';
import { useChangeOff, useDashboardMode, useOwn } from '../lib/upstreams';
import { hostLabel, originOrNull } from '../lib/addresses';
import { SendProgress } from './SendProgress';

/** Accounts to point at one address of their provider. */
export type AddressSwitch = { accounts: OwnAccount[]; url: string };

/**
 * Points some of your Sub2API accounts at another API address of their
 * provider (5.1), keeping each account's path: each account as
 * "name: from → to", at most 20 at a time, and the requests previewed first.
 * Only the base URL changes; the key, model list and every other setting stay.
 */
export function AddressSwitchModal({ upstream, target, onClose, onNotice }: { upstream: Upstream; target?: AddressSwitch; onClose(): void; onNotice: Notify }) {
  const changesOff = useChangeOff('accounts_route');
  const { trialOff } = useDashboardMode();
  const own = useOwn().data;
  const [followUp, setFollowUp] = useState<FollowUp>();
  const accounts = target?.accounts.slice(0, MAX_ROUTE_ACCOUNTS) ?? [];
  // Trial mode checks the accounts that move: one on another host surely does (one already on it may not, so it is left to the server).
  const goal = target ? originOrNull(target.url) : null;
  const moving = accounts.filter(account => !account.baseUrl || originOrNull(account.baseUrl) !== goal);
  const groupName = (groupId: string) => own?.groups.find(group => group.id === groupId)?.name;
  const off = changesOff ?? trialOff('accounts_route', { accounts: moving.map(account => ({ id: account.id, name: account.name, groups: account.groupIds.map(groupId => ({ id: groupId, name: groupName(groupId) })) })) });
  const more = (target?.accounts.length ?? 0) - accounts.length;
  const ids = accounts.map(account => account.id).join(',');
  const request = useMemo<ChangeRequest | null>(() => target && accounts.length ? { kind: 'accounts_route', accountIds: accounts.map(account => account.id), url: target.url } : null, [ids, target?.url]); // eslint-disable-line react-hooks/exhaustive-deps
  const flow = useChangeFlow(request, change => { appliedNotice(change, onNotice); onClose(); });
  const busy = flow.tracked.busy;
  useEffect(() => { if (target) { flow.restart(); setFollowUp(undefined); } }, [ids, target?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!target) return <Modal open={false} title="" onClose={onClose} />;
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  const to = hostLabel(target.url);
  return <Modal open wide title={`Switch ${accounts.length === 1 ? accounts[0]!.name : `${accounts.length} accounts`} to ${to}?`} description={`Changes only the base URL of ${accounts.length === 1 ? 'this account' : 'these accounts'} on your Sub2API, keeping any path such as /v1. The key, model list and other settings stay.`}
    onClose={onClose} dismissDisabled={busy}
    footer={flow.outcome ? <button className="button button-secondary" onClick={onClose}>Close</button> : <>
      <SendProgress tracking={flow.tracked} />
      <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
      <button className="button button-primary" onClick={flow.apply} disabled={!flow.ready || Boolean(off)} title={off}><Route size={14} /> {busy ? 'Switching…' : 'Switch'}</button>
    </>}>
    <div className="pd-form">
      {flow.outcome ? <FlowOutcome flow={flow} onFollowUp={setFollowUp} /> : <>
        <ul className="pd-switch-list" aria-label="Accounts to switch">{accounts.map(account => {
          const from = account.baseUrl ? hostLabel(originOrNull(account.baseUrl) ?? account.baseUrl) : 'no address';
          return <li key={account.id}><span className="mono">{account.name}</span>: <span className="mono pd-muted">{from}</span> <ArrowRight size={12} className="pd-muted" /> <b className="mono">{to}</b></li>;
        })}</ul>
        {more > 0 && <p className="pd-hint">The first {MAX_ROUTE_ACCOUNTS}; run it again for the rest ({more} more at {upstream.name}).</p>}
        <FlowPreview flow={flow} verb="Switch" />
      </>}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>
  </Modal>;
}
