import { useEffect, useMemo, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { ChangeRequest, MarginGroup, MarginRow, ProviderRole, ServeOption } from '@kineticrouter/portal-contract/upstreams';
import { supportsModelRouting } from '@kineticrouter/upstream-client';
import { Modal } from '../../components/Modal';
import { Badge } from '../../components/Ui';
import { MarginBadge, Segmented } from './ProviderUi';
import { ProviderGroupName, RoleSwitch, WritesOffNote, type Role } from './Layout';
import { TrialNote } from './ChangeSteps';
import { FlowOutcome, FlowPreview, type FollowUp } from './ChangeRun';
import { FollowUpModal, appliedNotice } from './UndoModal';
import type { Notify } from './Toast';
import { HealthBadge, ms, pct } from './HealthTable';
import { useChangeFlow } from '../lib/changes';
import { listText, useChangeOff, useDashboardMode, useHealth, useUpstreams } from '../lib/upstreams';
import { multiplier, notServedText, usd } from '../lib/format';
import { SendProgress } from './SendProgress';

const keyOf = (option: Pick<ServeOption, 'upstreamId' | 'group'>) => `${option.upstreamId}\u0000${option.group}`;

/**
 * The accounts choosing an `add` row puts the model in: those in this group
 * alone, since the plan leaves the list of an account that also serves
 * another group alone.
 */
const addable = (option: ServeOption) => option.addTo ? option.addTo.filter(account => !account.sharedWith.length) : [];
const plural = (count: number, one: string, many: string) => count === 1 ? one : many;

/** The C8 and C1 sentences (13.6): what a backup is, and why one is not offered outside Claude groups. */
export const BACKUP_TEXT = 'used when every provider that is on is full or unavailable.';
export const NO_BACKUP_TEXT = 'Backup is not offered here: Sub2API keeps one in Claude groups only.';
/** A Model Routing rule in a group Sub2API 0.2.26 does not route by model (any but Claude). */
export const IGNORED_RULE_TEXT = 'ignored by Sub2API 0.2.26';

/**
 * Which provider groups serve one model in one of your groups. Each is on,
 * a backup, or off. The steps Save will take are listed under the choices and
 * follow them, and Save sends the preview shown.
 */
export function ModelRoutingModal({ group, row, onClose, onNotice }: { group?: MarginGroup; row?: MarginRow; onClose(): void; onNotice: Notify }) {
  const changesOff = useChangeOff('model_routing');
  const { offFor, trialOff } = useDashboardMode();
  // Every step of this change touches the group, so trial mode needs it on its list.
  const off = changesOff ?? (group ? trialOff('model_routing', { groups: [{ id: group.group.id, name: group.group.name }] }) : undefined);
  const upstreams = useUpstreams();
  const health = useHealth('24h');
  const [mode, setMode] = useState<'auto' | 'choose'>('auto');
  const [roles, setRoles] = useState<Map<string, ProviderRole>>(new Map());
  const [followUp, setFollowUp] = useState<FollowUp>();
  const open = Boolean(group && row);

  /**
   * What serves the model today, as a starting point: flip only what should
   * change. While Sub2API decides, that is every provider group where an
   * account of yours in this group can take the model (`account: 'yes'`),
   * also one with no requests for it yet: shares count past traffic only, and
   * starting such a group as Off would make Save take the model out of its
   * account's list (strova, 9 Dec 2026).
   */
  const today = (model: MarginRow) => new Map<string, ProviderRole>([
    ...model.sources
      .filter(source => (source.share > 0 || source.role === 'backup') && model.options.some(option => keyOf(option) === keyOf(source)))
      .map(source => [keyOf(source), source.role] as const),
    ...(model.routingMode === 'auto' ? model.options.filter(option => option.account === 'yes').map(option => [keyOf(option), 'on'] as const) : []),
  ]);

  const request = useMemo<ChangeRequest | null>(() => {
    if (!group || !row) return null;
    const sources = mode === 'auto' ? null : row.options.filter(option => roles.has(keyOf(option))).map(option => ({ upstreamId: option.upstreamId, group: option.group, role: roles.get(keyOf(option))! }));
    return { kind: 'model_routing', groupId: group.group.id, model: row.model, sources };
  }, [group, row, mode, roles]);
  const flow = useChangeFlow(open ? request : null, change => { appliedNotice(change, onNotice); onClose(); });
  const busy = flow.tracked.busy;

  useEffect(() => {
    if (!row) return;
    flow.restart(); setFollowUp(undefined);
    if (row.routingMode === 'model') { setMode('choose'); setRoles(today(row)); }
    else { setMode('auto'); setRoles(new Map()); }
    // Reset when the dialog opens for a model.
  }, [row?.groupId, row?.model]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!group || !row || !request) return <Modal open={false} title="" onClose={onClose} />;
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;

  const perCall = row.billing === 'per_request';
  const routable = supportsModelRouting(group.group.platform);
  const noBackup = routable ? undefined : `${NO_BACKUP_TEXT} In a ${group.group.platform} group a provider is either on or off.`;
  const healthOf = (option: ServeOption) => health.data?.rows.find(item => item.upstreamId === option.upstreamId && item.group === option.group && (row.catalogModelId ? item.catalogModelId === row.catalogModelId : item.model === row.model));
  const roleOf = (option: ServeOption): Role => roles.get(keyOf(option)) ?? 'off';
  /** Why an `add` row cannot serve this model: every account it would add the model to also serves another of your groups. */
  const sharedReason = (option: ServeOption) => {
    const accounts = option.account === 'add' ? option.addTo ?? [] : [];
    if (!accounts.length || addable(option).length) return undefined;
    const others = [...new Set(accounts.flatMap(account => account.sharedWith))];
    return `${listText(accounts.map(account => account.name))} also ${plural(accounts.length, 'serves', 'serve')} your ${listText(others)} ${plural(others.length, 'group', 'groups')}, so ${plural(accounts.length, 'its model list is', 'their model lists are')} left alone. Give ${group.group.name} its own account at ${option.upstreamName} to serve this model.`;
  };
  /**
   * Why a provider group cannot be switched on here. An account of yours
   * there matched only by its domain blocks it, with the plan's own reason
   * (`hostFirst`). With an account of yours that serves the model, or one
   * whose list the model is added to, nothing new is made. With none, it
   * needs a set-up on its panel, which its panel type's switch must allow,
   * and trial mode's list too.
   */
  const cannotUse = (option: ServeOption) => option.notServed ? `${notServedText(option.notServed)}.`
    : option.hostFirst ? option.hostFirst
    : option.account === 'yes' ? undefined
    : option.account === 'add' ? sharedReason(option)
    : offFor('setup', [upstreams.data?.find(upstream => upstream.id === option.upstreamId)?.platform])
      ?? trialOff('model_routing', { providers: [{ id: option.upstreamId, name: option.upstreamName }] });
  /** The accounts a chosen `add` row puts this model in, named; a server that names none says "your account". */
  const addNames = (option: ServeOption) => option.addTo ? listText(addable(option).map(account => account.name)) : 'your account';
  const setRole = (option: ServeOption, role: Role) => {
    if (role !== 'off' && cannotUse(option)) return;
    setRoles(current => { const next = new Map(current); if (role === 'off') next.delete(keyOf(option)); else next.set(keyOf(option), role); return next; });
  };
  const ignored = !routable && row.routingRule;
  /** The accounts the preview's “Add” tick is about, by id. */
  const asked = new Set(flow.plan.data?.needsConfirm?.find(item => item.kind === 'add_models')?.accountIds ?? []);
  // A chosen `add` row serves this model only once the preview's “Add” is ticked when the tick is about every account it adds to, so Save waits for it.
  // It does not wait when one of them is put back without asking (this dashboard took the model out), nor for a tick about another row's account.
  // “Let Sub2API decide” counts every provider group as on (plan.ts), so there every `add` row is chosen.
  const waiting = !flow.ticks.has('add_models')
    ? row.options.filter(option => option.account === 'add' && (mode === 'auto' || roleOf(option) !== 'off') && addable(option).length > 0 && addable(option).every(account => asked.has(account.id)))
    : [];
  const waitingNames = waiting.flatMap(option => addable(option).map(account => account.name));
  const untickedAdd = waitingNames.length
    ? `Tick “Add” in the preview first, to put ${row.model} in ${waitingNames.length === 1 ? `${waitingNames[0]}’s model list` : `the model lists of ${listText(waitingNames)}`}.` : undefined;

  return <Modal open wide title={`${row.model} in ${group.group.name}`} description={`Which providers serve this model in your ${group.group.name} group (${multiplier(group.group.multiplier)}).`} onClose={onClose} dismissDisabled={busy}
    footer={flow.outcome ? <button className="button button-secondary" onClick={onClose}>Close</button> : <>
      <SendProgress tracking={flow.tracked} />
      {row.routingMode === 'model' && !busy && <button className="button button-secondary pd-footer-start" onClick={() => setMode('auto')} disabled={busy || mode === 'auto'}><RotateCcw size={14} /> Let Sub2API decide</button>}
      <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
      <button className="button button-primary" onClick={flow.apply} disabled={!flow.ready || Boolean(off) || Boolean(untickedAdd)} title={off ?? untickedAdd}>{busy ? 'Saving…' : 'Save'}</button>
    </>}>
    {flow.outcome ? <div className="pd-form pd-serve pd-serve-chooser"><FlowOutcome flow={flow} onFollowUp={setFollowUp} /></div> : <div className="pd-form pd-serve pd-serve-chooser">
      <Segmented label="How this model is routed" value={mode} onChange={value => {
        setMode(value);
        if (value === 'choose' && !roles.size) setRoles(today(row));
      }} options={[
        { id: 'auto', label: row.routingMode === 'group' ? 'Follow the group' : 'Let Sub2API decide', disabled: busy },
        { id: 'choose', label: 'Choose providers', disabled: busy },
      ]} />
      {ignored && <p className="pd-plan-warning"><span>The Model Routing rule <span className="mono">{row.routingRule}</span> in this {group.group.platform} group is {IGNORED_RULE_TEXT}: it routes by model in Claude groups only.</span></p>}
      {mode === 'auto'
        ? <p className="pd-hint">{row.routingMode === 'group'
            ? `Uses the ${group.group.name} group’s routing, set by hand.`
            : 'Your Sub2API uses every account in this group that serves this model, as it normally does. The dashboard only watches which providers end up serving it.'} Now: {row.sources.filter(source => source.share > 0).length ? row.sources.filter(source => source.share > 0).map(source => `${source.upstreamName} · ${source.group}`).join(', ') : 'no known provider'}.</p>
        : <>
          <div className="data-table-wrap"><table className="data-table pd-serve-table pd-serve-choose">
            <thead><tr><th>Provider · group</th><th className="align-right">{perCall ? 'Cost per call' : 'Cost per 1M'}</th><th className="align-right">Your margin</th><th>Health · 24 h</th><th>Account</th><th className="align-right">Use</th></tr></thead>
            <tbody>{row.options.map(option => {
              const role = roleOf(option);
              const status = healthOf(option);
              const cannot = role === 'off' ? cannotUse(option) : undefined;
              return <tr key={keyOf(option)} className={role === 'on' ? 'pd-serve-on' : role === 'backup' ? 'pd-serve-backup' : ''} onClick={() => { if (!busy) setRole(option, role === 'off' ? 'on' : 'off'); }} title={cannot}>
                <td><ProviderGroupName upstreamId={option.upstreamId} upstreamName={option.upstreamName} group={option.group} size={16} />{option.notServed ? <small className="pd-text-warning pd-block">{notServedText(option.notServed)}</small> : option.source === 'missing' && <small className="pd-text-warning pd-block">No price known yet</small>}</td>
                <td className="align-right mono">{usd(option.realBlended)}</td>
                <td className="align-right"><MarginBadge value={option.marginPct} /></td>
                <td>{status && status.status !== 'idle' ? <span className="pd-serve-health"><HealthBadge status={status.status} /><small className="pd-muted mono">{pct(status.successPct)} · {ms(status.ttft?.p50)}</small></span> : <span className="pd-muted">No traffic</span>}</td>
                <td><div className="pd-serve-account">{option.hostFirst ? <><Badge tone="warning">Address not listed</Badge><small className="pd-muted pd-block">{option.hostFirst}</small></>
                  : option.account === 'yes' ? <Badge tone="success">Your account</Badge>
                  : option.account === 'add' ? sharedReason(option)
                    ? <><Badge>Your account</Badge><small className="pd-muted pd-block">{sharedReason(option)}</small></>
                    : <><Badge tone="success">Your account</Badge><small className="pd-muted pd-block">Adds {row.model} to {addNames(option)}</small></>
                  : role !== 'off' ? <Badge tone="info">Will be set up</Badge>
                  : cannot && !option.notServed ? <small className="pd-muted">{cannot}</small>
                  : option.account === 'provider' ? <Badge tone="warning">Account, group unknown</Badge> : <Badge>No account yet</Badge>}</div></td>
                <td className="align-right"><RoleSwitch value={role} onChange={next => setRole(option, next)} label={`Use ${option.upstreamName} · ${option.group}`} noBackup={noBackup} disabled={busy || Boolean(cannot)} /></td>
              </tr>;
            })}</tbody>
          </table></div>
          {!row.options.length && <p className="pd-muted">No provider in this dashboard sells this model yet.</p>}
          <p className="pd-hint"><b>On</b>: takes this model’s requests first while it has room. With several on, Sub2API shares them its own way and the cost shown is their average. {routable
            ? <><b>Backup</b>: {BACKUP_TEXT}</>
            : <>{NO_BACKUP_TEXT}</>} <b>Off</b>: never used for this model; its other models keep working.</p>
        </>}
      {(mode === 'choose' || row.routingMode === 'model') && <FlowPreview flow={flow} verb="Save" summary />}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>}
  </Modal>;
}
