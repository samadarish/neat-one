import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { ModelRoutingModal } from './ModelRoutingModal';

/**
 * Where the dialog opens. `models`: the ones suggested (marked, still off);
 * `turnOn`: the one whose Set up was pressed, switched on. Nothing else
 * starts on (13 Dec 2026: every priced model started on, so models this
 * provider group already served were set up again).
 */
export type SetupPreset = { upstreamId: string; upstreamName: string; group?: string; groupId?: string; models?: string[]; turnOn?: string[] };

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
  /** A model this provider group serves already, opened in its provider chooser to change how it is served. */
  const [routingModel, setRoutingModel] = useState<string>();
  const upstreamId = preset?.upstreamId;

  /** Its groups, each with the models of your groups it could serve. */
  const offers = useMemo(() => {
    const byGroup = new Map<string, Array<{ groupId: string; row: MarginRow; option: MarginRow['options'][number] }>>();
    for (const group of margins.data?.groups ?? []) for (const row of group.rows) for (const option of row.options) {
      if (option.upstreamId !== upstreamId) continue;
      const list = byGroup.get(option.group) ?? [];
      list.push({ groupId: group.group.id, row, option });
      byGroup.set(option.group, list);
    }
    return [...byGroup.entries()].map(([name, rows]) => ({ name, rows })).sort((left, right) => right.rows.length - left.rows.length);
  }, [margins.data, upstreamId]);
  const offer = offers.find(item => item.name === providerGroup);
  // Switching a model on or off leaves the provider's options and group order unchanged.
  const { ownGroups, options } = useMemo(() => {
    const rows = new Map<string, MarginRow[]>();
    const options = new Map<MarginRow, MarginRow['options'][number]>();
    for (const item of offer?.rows ?? []) {
      const list = rows.get(item.groupId) ?? [];
      list.push(item.row);
      rows.set(item.groupId, list);
      if (!options.has(item.row)) options.set(item.row, item.option);
    }
    const ownGroups = (margins.data?.groups ?? []).map(({ group }) => ({ group, rows: rows.get(group.id) ?? [] }))
      .filter(item => item.rows.length);
    return { ownGroups, options };
  }, [margins.data, offer]);
  const own = ownGroups.find(item => item.group.id === groupId);
  const optionOf = (row: MarginRow) => options.get(row);
  /** Models already in use stay on. Do not send them a second time. */
  const inUse = (row: MarginRow) => optionOf(row)?.account === 'yes';
  const addable = useCallback((row: MarginRow) => {
    const option = options.get(row);
    return !!option && !option.notServed && option.account !== 'yes';
  }, [options]);
  const pairAsked = (own && preset?.groupId === own.group.id && preset.group === providerGroup) || false;
  const suggested = pairAsked && own ? own.rows.filter(row => preset!.models?.includes(row.model) && addable(row)).map(row => row.model) : [];
  const routable = own ? supportsModelRouting(own.group.platform) : true;
  // No account of yours buys from this provider group in that group yet: the set-up makes a key and an account (trial mode then needs the provider too).
  const newAccount = Boolean(own?.rows.length) && own!.rows.every(row => { const account = optionOf(row)?.account; return account === 'no' || account === 'provider'; });
  const off = changesOff ?? (own && upstreamId ? trialOff('setup', { groups: [{ id: own.group.id, name: own.group.name }], ...(newAccount ? { providers: [{ id: upstreamId, name: preset?.upstreamName }] } : {}) }) : undefined);

  const request = useMemo<ChangeRequest | null>(() => {
    if (!upstreamId || !own || !models.size) return null;
    return { kind: 'setup', upstreamId, group: providerGroup, groupId: own.group.id, models: own.rows.filter(row => models.has(row.model) && addable(row)).map(row => row.model), start: routable ? start : 'shared' };
  }, [upstreamId, own, providerGroup, models, start, routable, addable]);
  const flow = useChangeFlow(preset ? request : null, change => { appliedNotice(change, onNotice); onClose(); });
  const busy = flow.tracked.busy;

  // Opening: the group asked for, else the one that serves most of what you sell.
  useEffect(() => {
    if (!preset || !offers.length) return;
    flow.restart(); setFollowUp(undefined);
    setProviderGroup(preset.group && offers.some(item => item.name === preset.group) ? preset.group : offers[0]!.name);
    setGroupId(preset.groupId ?? '');
    setModels(new Set()); setRoutingModel(undefined);
    // Reset when the dialog opens for another provider, group or model.
  }, [preset?.upstreamId, preset?.group, preset?.groupId, preset?.models?.join(), preset?.turnOn?.join(), offers.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  // A provider group that none of the chosen group's models are in: move to the first of your groups it can serve.
  useEffect(() => {
    if (!offer || own) return;
    setGroupId(ownGroups[0]?.group.id ?? '');
    setModels(new Set());
  }, [offer, own, ownGroups]);
  // A new pair of groups starts with nothing to add switched on, but the model whose Set up was pressed; what it serves already shows on and stays as it is.
  useEffect(() => {
    if (!own || models.size) return;
    const pressed = pairAsked ? preset?.turnOn ?? [] : [];
    setModels(new Set(own.rows.filter(row => pressed.includes(row.model) && addable(row)).map(row => row.model)));
    if (!supportsModelRouting(own.group.platform)) setStart('shared');
  }, [own?.group.id, providerGroup]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!preset) return <Modal open={false} title="" onClose={onClose} />;
  if (followUp) return <FollowUpModal followUp={followUp} onClose={onClose} onNotice={onNotice} />;
  const routingGroup = routingModel ? margins.data?.groups.find(group => group.group.id === own?.group.id) : undefined;
  const routingRow = routingGroup?.rows.find(row => row.model === routingModel);
  if (routingGroup && routingRow) return <ModelRoutingModal group={routingGroup} row={routingRow} onClose={() => setRoutingModel(undefined)} onNotice={onNotice} />;
  const toggle = (model: string) => setModels(current => {
    const next = new Set(current);
    if (next.has(model)) next.delete(model);
    else if (own?.rows.some(row => row.model === model && addable(row))) next.add(model);
    return next;
  });
  const where = `${preset.upstreamName} · ${providerGroup}`;
  const using = own?.rows.filter(inUse).length ?? 0;
  const adding = own?.rows.filter(row => models.has(row.model) && addable(row)).length ?? 0;
  const toTurnOn = suggested.filter(model => !models.has(model));
  const noRouting = own ? `Sub2API orders providers in Claude groups only. In a ${own.group.platform} group a new provider shares the requests.` : undefined;
  const plan = flow.plan;

  return <Modal open wide title={`Use ${preset.upstreamName} in your groups`} description="Select models to add. Review the provider key, Sub2API account and routing changes before setup." onClose={onClose} dismissDisabled={busy}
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
        <label className="pd-field"><span>Provider group</span>
          <select className="compact-select" value={providerGroup} disabled={busy} onChange={event => { setProviderGroup(event.target.value); setModels(new Set()); }}>
            {offers.map(item => <option key={item.name} value={item.name}>{item.name} · {new Set(item.rows.map(entry => entry.row.model)).size} of your models</option>)}
          </select></label>
        <label className="pd-field"><span>Your group</span>
          <select className="compact-select" value={own?.group.id ?? ''} disabled={busy} onChange={event => { setGroupId(event.target.value); setModels(new Set()); }}>
            {ownGroups.map(item => { const used = item.rows.filter(inUse).length; return <option key={item.group.id} value={item.group.id}>{item.group.name} {multiplier(item.group.multiplier)} · {item.rows.length} model{item.rows.length === 1 ? '' : 's'} in common{used ? `, ${used} in use` : ''}</option>; })}
          </select></label>
        <div className="pd-field"><span>It starts as</span>
          <Segmented label="How it starts" value={routable ? start : 'shared'} onChange={setStart} options={[
            { id: 'main', label: 'First choice', disabled: !routable || busy, title: routable ? undefined : noRouting },
            { id: 'shared', label: 'Shared', disabled: busy },
            { id: 'backup', label: 'Backup', disabled: !routable || busy, title: routable ? undefined : noRouting },
          ]} /></div>
      </div>
      <p className="pd-hint">{startText[routable ? start : 'shared']}{!routable && noRouting ? ` ${noRouting}` : ''}</p>
      {own && <p className="pd-hint pd-setup-count">
        {using === own.rows.length ? `Every one of these models uses ${where} already, so there is nothing to add. To change how one is served, press Change on its row.`
          : <>{using > 0 && `${using} of these models use ${where} already: they show on and stay as they are. `}{adding ? `${adding} model${adding === 1 ? '' : 's'} to add.` : 'Switch on the models to add.'}</>}
        {toTurnOn.length > 0 && <> <button type="button" className="pd-link" disabled={busy} onClick={() => setModels(current => new Set([...current, ...toTurnOn]))}>Switch on the {toTurnOn.length === 1 ? 'suggested one' : `${toTurnOn.length} suggested`}</button></>}
      </p>}

      {own && <div className="data-table-wrap"><table className="data-table pd-serve-table">
        <thead><tr><th>Model in {own.group.name}</th><th className="align-right">Cost here<small>$ per 1M, blended</small></th><th>Today<small>margin, served by</small></th><th>After the set-up<small>margin, served by</small></th><th className="align-right">Add</th></tr></thead>
        <tbody>{own.rows.map(row => {
          const option = optionOf(row)!;
          const used = inUse(row);
          const on = used || models.has(row.model);
          const today = row.sources.filter(source => source.share > 0);
          const after = on && !used ? plan.data?.effects.find(effect => effect.groupId === own.group.id && effect.model === row.model)?.after : undefined;
          return <tr key={row.model} className={used ? 'pd-serve-on pd-serve-in-use' : on ? 'pd-serve-on' : ''} onClick={() => { if (!busy && !used) toggle(row.model); }}>
            <td><div className="pd-model"><span className={`pd-vendor-dot pd-vendor-${row.vendor}`} /><span className="mono">{row.model}</span></div>{option.notServed ? <small className="pd-text-warning pd-block">{notServedText(option.notServed)}</small> : option.source === 'missing' ? <small className="pd-text-warning pd-block">No price known yet</small> : !used && suggested.includes(row.model) && <small className="pd-muted pd-block">Suggested</small>}</td>
            <td className="align-right mono">{usd(option.realBlended)}</td>
            <td><EffectMargin side={{ cost: null, marginPct: row.margin.blended, ...unknownCostOf(row) }} /><small className="pd-muted pd-block">{today.length ? today.map(source => `${source.upstreamName} · ${source.group}`).join(', ') : 'No known provider'}</small></td>
            <td>{used ? <><span className="pd-muted">In use already, left as it is</span> <button type="button" className="pd-link" disabled={busy} onClick={event => { event.stopPropagation(); setRoutingModel(row.model); }} title={`Choose which providers serve ${row.model} in ${own.group.name}`}>Change</button></>
              : after ? <><EffectMargin side={after} /><small className="pd-muted pd-block">{after.servedBy.join(', ') || 'No known provider'}{after.backup.length > 0 && `, backup ${after.backup.join(', ')}`}</small></> : <span className="pd-muted">{on ? '…' : 'Not added'}</span>}</td>
            <td className="align-right" title={used ? `${row.model} uses ${where} already` : undefined}><Switch checked={on} onChange={() => toggle(row.model)} label={used ? `${row.model} uses ${where} already` : `Add ${row.model}`} disabled={busy || used || (!on && Boolean(option.notServed))} /></td>
          </tr>;
        })}</tbody>
      </table></div>}
      {request && <FlowPreview flow={flow} verb="Set up" />}
      <WritesOffNote reason={off} />
      <TrialNote />
    </div>}
  </Modal>;
}
