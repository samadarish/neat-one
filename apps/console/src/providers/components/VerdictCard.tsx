import { useState } from 'react';
import { ChevronDown, CircleCheck, CircleHelp, CircleMinus, Lock, PlugZap, TrendingUp, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ProviderVerdict, Upstream, VerdictLine } from '@kineticrouter/portal-contract/upstreams';
import { Button, Card } from '../../components/Ui';
import { MarginBadge } from './ProviderUi';
import { EffectMargin } from './ChangeSteps';
import type { SetupPreset } from './SetupModal';
import { useChangeOff, useOwn, useVerdicts } from '../lib/upstreams';
import { balance, usd } from '../lib/format';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const looks: Record<ProviderVerdict['verdict'], { title: string; tone: string; icon: LucideIcon }> = {
  worth_it: { title: 'Worth using', tone: 'good', icon: TrendingUp },
  in_use: { title: 'In use, nothing more to gain', tone: 'plain', icon: CircleCheck },
  no_gain: { title: 'Not cheaper for you', tone: 'plain', icon: CircleMinus },
  no_match: { title: 'Sells nothing your groups sell', tone: 'plain', icon: CircleMinus },
  unknown: { title: 'Can’t tell yet', tone: 'plain', icon: CircleHelp },
};

/** The verdict in one sentence, the way you would say it. */
export function verdictSentence(verdict: ProviderVerdict): string {
  const week = verdict.days === 7 ? 'a week' : `every ${verdict.days} days`;
  switch (verdict.verdict) {
    case 'worth_it': {
      const cheaper = verdict.cheaperFor ? `Cheaper than what serves ${verdict.cheaperFor} of your models now${verdict.gainUsd >= 0.01 ? `: about ${balance(verdict.gainUsd)} more profit ${week} at your current traffic` : ''}.` : '';
      const fills = verdict.fillsGaps ? `${cheaper ? ' It also gives' : 'Gives'} a known cost to ${plural(verdict.fillsGaps, 'model')} that nothing prices now.` : '';
      return `${cheaper}${fills}`;
    }
    case 'in_use': return `It serves ${plural(verdict.servingFor, 'model')} in your groups. Nothing else it sells beats what you use now.`;
    case 'no_gain': return `Your groups sell ${plural(verdict.lines.length, 'model')} it offers, and none would cost less here than now.`;
    case 'no_match': return 'None of your groups sell a model it offers. Match its model names under Prices if that looks wrong.';
    case 'unknown': return 'Its prices are not known yet. Sync it, or run a price test.';
  }
}

const kindText: Record<VerdictLine['kind'], string> = { cheaper: 'Cheaper', fills_gap: 'Gives it a cost', serving: 'Serving now', dearer: 'Costs more', no_price: 'Price not known' };

/**
 * Is this provider worth using? The answer in a sentence, what to weigh
 * against it, and the models it would help, each one step from being set up.
 */
export function VerdictCard({ upstream, expanded, onSetup }: { upstream: Upstream; expanded: boolean; onSetup(preset: SetupPreset): void }) {
  const verdicts = useVerdicts();
  // With set-ups off the buttons still open the dialog, which shows the preview and keeps Set up off with this reason.
  const writesOff = useChangeOff('setup', [upstream.platform]);
  const own = useOwn();
  const verdict = verdicts.data?.find(item => item.upstreamId === upstream.id);
  // Accounts this dashboard set up here that have had no traffic yet: their share is counted as equal for their first 7 days (routing.ts NEW_ACCOUNT_DAYS).
  const fresh = (own.data?.accounts ?? []).filter(account => account.match.upstreamId === upstream.id && account.madeHere && !account.requests);
  const [open, setOpen] = useState(expanded);
  const [all, setAll] = useState(false);
  if (!verdict) return verdicts.isLoading ? <Card className="pd-verdict plain"><div className="pd-verdict-head"><span className="pd-verdict-icon"><CircleHelp size={18} /></span><div><strong>Is it worth using?</strong><span>Comparing its prices with what your groups pay now…</span></div></div></Card> : null;
  const look = looks[verdict.verdict];
  const Icon = look.icon;
  const useful = verdict.lines.filter(line => line.kind === 'cheaper' || line.kind === 'fills_gap');
  const shown = all ? verdict.lines : verdict.lines.slice(0, Math.max(5, useful.length));
  /** The set-up dialog opens on the line's groups, with every model of that pair this provider would help marked as suggested; a line's own Set up switches its model on. */
  const preset = (line: VerdictLine, pressed = false): SetupPreset => ({
    upstreamId: upstream.id, upstreamName: upstream.name, group: line.providerGroup, groupId: line.groupId,
    models: useful.filter(other => other.groupId === line.groupId && other.providerGroup === line.providerGroup).map(other => other.model),
    ...(pressed ? { turnOn: [line.model] } : {}),
  });

  return <Card className={`pd-verdict ${look.tone}`}>
    <div className="pd-verdict-head">
      <span className="pd-verdict-icon"><Icon size={18} /></span>
      <div>
        <strong>{look.title}</strong>
        <span>{verdictSentence(verdict)}</span>
        {verdict.cautions.length > 0 && <small className="pd-verdict-caution"><TriangleAlert size={12} /> {verdict.cautions.join(' ')}</small>}
        {fresh.length > 0 && <small className="pd-muted pd-verdict-new">{fresh.length === 1 ? `${fresh[0]!.name} was set up here and is new, with no traffic yet` : `${fresh.length} accounts set up here are new, with no traffic yet`}: until requests arrive, {fresh.length === 1 ? 'its' : 'their'} share is counted as equal to the other providers’.</small>}
        {writesOff && verdict.lines.length > 0 && <small className="pd-writes-off"><Lock size={12} aria-hidden="true" /> {writesOff}</small>}
      </div>
      <div className="pd-verdict-actions">
        {verdict.lines.length > 0 && <button className="pd-link" onClick={() => setOpen(value => !value)} aria-expanded={open}>{open ? 'Hide the models' : `See the ${plural(verdict.lines.length, 'model')}`} <ChevronDown size={13} className={open ? 'pd-flip' : ''} /></button>}
        {verdict.lines.length > 0 && <Button variant={useful.length ? 'primary' : 'secondary'} onClick={() => onSetup(useful[0] ? preset(useful[0]) : { upstreamId: upstream.id, upstreamName: upstream.name })} title={writesOff ? `See what it would do. ${writesOff}` : 'Make a key there, add the account on your Sub2API and put it in your group'}><PlugZap size={15} /> Use in my groups</Button>}
      </div>
    </div>
    {open && verdict.lines.length > 0 && <div className="data-table-wrap"><table className="data-table pd-verdict-table">
      <thead><tr>
        <th>Your group · model</th>
        <th>Now<small>served by, margin</small></th>
        <th>With {upstream.name}<small>its group, cost per 1M, margin</small></th>
        <th className="align-right">Requests<small>last {verdict.days} days</small></th>
        <th className="align-right">Extra profit<small>{verdict.days === 7 ? 'a week' : `per ${verdict.days} days`}</small></th>
        <th aria-label="Set up" />
      </tr></thead>
      <tbody>{shown.map(line => <tr key={`${line.groupId}/${line.model}`} className={line.kind === 'dearer' || line.kind === 'no_price' ? 'pd-verdict-dim' : ''}>
        <td><span className="pd-group">{line.groupName}</span> <span className="mono">{line.model}</span></td>
        <td><span className="pd-verdict-now">{line.now.servedBy.length ? line.now.servedBy.join(', ') : <span className="pd-text-warning">No known cost</span>}</span> <EffectMargin side={line.now} /></td>
        <td><span className="pd-group">{line.providerGroup}</span> <span className="mono">{usd(line.cost)}</span> <MarginBadge value={line.marginPct} /></td>
        <td className="align-right mono">{line.requests.toLocaleString('en-US')}</td>
        <td className="align-right">{line.kind === 'cheaper' ? <b className="mono pd-text-success">+{balance(line.gainUsd)}</b> : <span className="pd-muted">{kindText[line.kind]}</span>}</td>
        <td className="align-right">{line.kind === 'cheaper' || line.kind === 'fills_gap'
          ? <button className="button button-secondary pd-button-sm" onClick={() => onSetup(preset(line, true))} title={writesOff ? `See what it would do. ${writesOff}` : undefined}><PlugZap size={13} /> Set up</button>
          : line.kind === 'serving' ? <span className="pd-muted">In use</span> : null}</td>
      </tr>)}</tbody>
    </table></div>}
    {open && verdict.lines.length > shown.length && <button className="pd-link pd-verdict-more" onClick={() => setAll(true)}>Show all {verdict.lines.length}</button>}
    {open && <p className="pd-hint pd-verdict-note">Each model’s last {verdict.days} days of requests in your group, priced at what serves it now and at this provider’s cheapest group for it. Extra profit is the difference.</p>}
  </Card>;
}
