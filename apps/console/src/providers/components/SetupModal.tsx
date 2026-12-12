import { useEffect, useMemo, useState } from 'react';
import { PlugZap } from 'lucide-react';
import type { ChangeRequest, MarginRow, SetupStart } from '@kineticrouter/portal-contract/upstreams';
import { supportsModelRouting, unknownCostOf } from '@kineticrouter/upstream-client';
import { Modal } from '../../components/Modal';
import { EmptyState, ErrorState, LoadingState } from '../../components/Ui';
import { Segmented } from './ProviderUi';
import { Switch, WritesOffNote } from './Layout';
import { EffectMargin, TrialNote } from './ChangeSteps';
import { FlowOutcome, FlowPreview, type FollowUp } from './ChangeRun';
import { FollowUpModal, appliedNotice } from './UndoModal';
import type { Notify } from './Toast';
import { useChangeFlow } from '../lib/changes';
import { useChangeOff, useDashboardMode, useMargins, useUpstreams } from '../lib/upstreams';
import { multiplier, notServedText, usd } from '../lib/format';
import { SendProgress } from './SendProgress';

export type SetupPreset = { upstreamId: string; upstreamName: string; group?: string; groupId?: string; models?: string[] };

/** How it starts, in Sub2API 0.2.26's terms: routed accounts are used first while they have room, and the others take the overflow and outages (C8). */
export const startText: Record<SetupStart, string> = {
  main: 'Requests for these models go here first while it has room. The providers serving them today take the overflow and outages.',
  shared: 'It joins the providers serving these models today. Sub2API shares the requests between them.',
  backup: 'The providers serving these models today keep them. This one is used when they are all full or unavailable.',
};

/**
 * Start using a provider group in one of your groups, without opening either
 * panel: a key on the provider, an account for it on your Sub2API, the account
 * in your group, and the routing. Every request is listed before it is sent,
 * and Set up sends the preview shown.
 */
export function SetupModal({ preset, onClose, onNotice }: { preset?: SetupPreset; onClose(): void; onNotice: Notify }) {
  const margins = useMargins();
  const upstreams = useUpstreams();
  const changesOff = useChangeOff('setup', [upstreams.data?.find(upstream => upstream.id === preset?.upstreamId)?.platform]);
  const { trialOff } = useDashboardMode();
  const [providerGroup, setProviderGroup] = useState('');
  const [groupId, setGroupId] = useState('');
  const [models, setModels] = useState<Set<string>>(new Set());
  const [start, setStart] = useState<SetupStart>('main');
  const [followUp, setFollowUp] = useState<FollowUp>();
  const upstreamId = preset?.upstreamId;

  /** Its groups, each with the models of your groups it could serve. */
  const offers = useMemo(() => {
    const byGroup = new Map<string, Array<{ groupId: string; row: MarginRow }>>();
    for (const group of margins.data?.groups ?? []) for (const row of group.rows) for (const option of row.options) {
      if (option.upstreamId !== upstreamId) continue;
      const list = byGroup.get(option.group) ?? [];
      list.push({ groupId: group.group.id, row });
      byGroup.set(option.group, list);
    }
    return [...byGroup.entries()].map(([name, rows]) => ({ name, rows })).sort((left, right) => right.rows.length - left.rows.length);
  }, [margins.data, upstreamId]);
  const offer = offers.find(item => item.name === providerGroup);
  const ownGroups = (margins.data?.groups ?? []).map(group => ({ group: group.group, rows: offer?.rows.filter(item => item.groupId === group.group.id).map(item => item.row) ?? [] })).filter(item => item.rows.length);
  const own = ownGroups.find(item => item.group.id === groupId);
  const optionOf = (row: MarginRow) => row.options.find(option => option.upstreamId === upstreamId && option.group === providerGroup);
  const routable = own ? supportsModelRouting(own.group.platform) : true;
  // No account of yours buys from this provider group in that group yet: the set-up makes a key and an account (trial mode then needs the provider too).
  const newAccount = Boolean(own?.rows.length) && own!.rows.every(row => { const account = optionOf(row)?.account; return account === 'no' || account === 'provider'; });
  const off = changesOff ?? (own && upstreamId ? trialOff('setup', { groups: [{ id: own.group.id, name: own.group.name }], ...(newAccount ? { providers: [{ id: upstreamId, name: preset?.upstreamName }] } : {}) }) : undefined);

  const request = useMemo<ChangeRequest | null>(() => {
    if (!upstreamId || !own || !models.size) return null;
    return { kind: 'setup', upstreamId, group: providerGroup, groupId: own.group.id, models: own.rows.map(row => row.model).filter(model => models.has(model)), start: routable ? start : 'shared' };
  }, [upstreamId, own, providerGroup, models, start, routable]);
  const flow = useChangeFlow(preset ? request : null, change => { appliedNotice(change, onNotice); onClose(); });
  const busy = flow.tracked.busy;

  // Opening: the group asked for, else the one that serves most of what you sell.
  useEffect(() => {
    if (!preset || !offers.length) return;
    flow.restart(); setFollowUp(undefined);
    setProviderGroup(preset.group && offers.some(item => item.name === preset.group) ? preset.group : offers[0]!.name);
    setGroupId(preset.groupId ?? '');
    setModels(new Set());
    // Reset when the dialog opens for another provider, group or model.
  }, [preset?.upstreamId, preset?.group, preset?.groupId, preset?.models?.join(), offers.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  // A provider group that none of the chosen group's models are in: move to the first of your groups it can serve.
  useEffect(() => {
    if (!offer || own) return;
    setGroupId(ownGroups[0]?.group.id ?? '');
    setModels(new Set());
  }, [offer, own]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new pair of groups starts with every model whose price is known (or the ones asked for).
  useEffect(() => {
    if (!own || models.size) return;
    const asked = preset?.groupId === own.group.id && preset.group === providerGroup ? preset.models : undefined;
    // A model the provider group said it does not serve is never switched on here.
    const served = own.rows.filter(row => !optionOf(row)?.notServed);
    const priced = served.filter(row => asked ? asked.includes(row.model) : optionOf(row)?.realBlended !== null).map(row => row.model);
    setModels(new Set(priced.length ? priced : served.map(row => row.model)));
    if (!supportsModelRouting(own.group.platform)) setStart('shared');
  }, [own?.group.id, providerGroup]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!preset) return <Modal open={false} title="" onClose={onClose} />;
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  const toggle = (model: string) => setModels(current => {
    const next = new Set(current);
    if (next.has(model)) next.delete(model);
    else if (!own?.rows.some(row => row.model === model && optionOf(row)?.notServed)) next.add(model);
    return next;
  });
  const noRouting = own ? `Sub2API orders providers in Claude groups only. In a ${own.group.platform} group a new provider shares the requests.` : undefined;
  const plan = flow.plan;

  return <Modal open wide title={`Use ${preset.upstreamName} in your groups`} description="The dashboard makes a key on the provider, adds an account for it on your Sub2API and puts it in your group. Check the steps, then apply." onClose={onClose} dismissDisabled={busy}
    footer={flow.outcome ? <button className="button button-secondary" onClick={onClose}>Close</button> : <>
      <SendProgress tracking={flow.tracked} />
      <button className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button>
      <button className="button button-primary" onClick={flow.apply} disabled={!flow.ready || Boolean(off)} title={off}><PlugZap size={15} /> {busy ? 'Setting up…' : 'Set up'}</button>
    </>}>
    {margins.isLoading ? <LoadingState shape="form" /> : margins.isError ? <ErrorState error={margins.error} retry={() => void margins.refetch()} />
    : !offers.length ? <EmptyState title="Nothing to set up" description={`None of your groups sell a model that ${preset.upstreamName} offers. Sync it, or match its model names under Prices.`} />
    : flow.outcome ? <div className="pd-form pd-serve pd-setup"><FlowOutcome flow={flow} onFollowUp={setFollowUp} /></div>
    : <div className="pd-form pd-serve pd-setup">
      <div className="pd-setup-pick">
        <label className="pd-field"><span>Buy from its group</span>
          <select className="compact-select" value={providerGroup} disabled={busy} onChange={event => { setProviderGroup(event.target.value); setModels(new Set()); }}>
            {offers.map(item => <option key={item.name} value={item.name}>{item.name} · {new Set(item.rows.map(entry => entry.row.model)).size} of your models</option>)}
          </select></label>
        <label className="pd-field"><span>For your group</span>
          <select className="compact-select" value={own?.group.id ?? ''} disabled={busy} onChange={event => { setGroupId(event.target.value); setModels(new Set()); }}>
            {ownGroups.map(item => <option key={item.group.id} value={item.group.id}>{item.group.name} {multiplier(item.group.multiplier)} · {item.rows.length} model{item.rows.length === 1 ? '' : 's'} in common</option>)}
          </select></label>
        <div className="pd-field"><span>It starts as</span>
          <Segmented label="How it starts" value={routable ? start : 'shared'} onChange={setStart} options={[
            { id: 'main', label: 'First choice', disabled: !routable || busy, title: routable ? undefined : noRouting },
            { id: 'shared', label: 'Shared', disabled: busy },
            { id: 'backup', label: 'Backup', disabled: !routable || busy, title: routable ? undefined : noRouting },
          ]} /></div>
      </div>
      <p className="pd-hint">{startText[routable ? start : 'shared']}{!routable && noRouting ? ` ${noRouting}` : ''}</p>

      {own && <div className="data-table-wrap"><table className="data-table pd-serve-table">
        <thead><tr><th>Model in {own.group.name}</th><th className="align-right">Cost here<small>$ per 1M, blended</small></th><th>Today<small>margin, served by</small></th><th>After the set-up<small>margin, served by</small></th><th className="align-right">Add</th></tr></thead>
        <tbody>{own.rows.map(row => {
          const option = optionOf(row)!;
          const on = models.has(row.model);
          const today = row.sources.filter(source => source.share > 0);
          const after = on ? plan.data?.effects.find(effect => effect.groupId === own.group.id && effect.model === row.model)?.after : undefined;
          return <tr key={row.model} className={on ? 'pd-serve-on' : ''} onClick={() => { if (!busy) toggle(row.model); }}>
            <td><div className="pd-model"><span className={`pd-vendor-dot pd-vendor-${row.vendor}`} /><span className="mono">{row.model}</span></div>{option.notServed ? <small className="pd-text-warning pd-block">{notServedText(option.notServed)}</small> : option.source === 'missing' && <small className="pd-text-warning pd-block">No price known yet</small>}</td>
            <td className="align-right mono">{usd(option.realBlended)}</td>
            <td><EffectMargin side={{ cost: null, marginPct: row.margin.blended, ...unknownCostOf(row) }} /><small className="pd-muted pd-block">{today.length ? today.map(source => `${source.upstreamName} · ${source.group}`).join(', ') : 'No known provider'}</small></td>
            <td>{after ? <><EffectMargin side={after} /><small className="pd-muted pd-block">{after.servedBy.join(', ') || 'No known provider'}{after.backup.length > 0 && `, backup ${after.backup.join(', ')}`}</small></> : <span className="pd-muted">{on ? '…' : 'Not added'}</span>}</td>
            <td className="align-right"><Switch checked={on} onChange={() => toggle(row.model)} label={`Add ${row.model}`} disabled={busy || (!on && Boolean(option.notServed))} /></td>
          </tr>;
        })}</tbody>
      </table></div>}
      {own && !models.size && <p className="pd-form-error" role="alert">Switch on at least one model.</p>}
      {request && <FlowPreview flow={flow} verb="Set up" />}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>}
  </Modal>;
}
