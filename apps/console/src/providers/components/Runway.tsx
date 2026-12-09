import type { Runway } from '@kineticrouter/portal-contract/upstreams';
import { balance, relative } from '../lib/format';

const tones: Record<Runway['status'], string> = { empty: 'danger', critical: 'danger', low: 'warning', ok: 'ok', idle: 'muted', unknown: 'muted' };

/** “About 10 days left”, in as few words as the number allows. */
export function runwayText(runway: Runway | undefined): string {
  if (!runway || runway.status === 'unknown') return 'Balance not read yet';
  if (runway.status === 'empty') return 'Out of balance';
  if (runway.status === 'idle' || runway.daysLeft === null) return 'Not being spent';
  const days = runway.daysLeft;
  if (days < 1) return 'Runs out today';
  if (days < 2) return 'About 1 day left';
  if (days < 60) return `About ${Math.floor(days)} days left`;
  if (days < 365) return `About ${Math.floor(days / 30)} months left`;
  return 'Over a year left';
}

/** How the estimate was reached, for a tooltip. */
export function runwayDetail(runway: Runway | undefined): string {
  if (!runway || runway.status === 'unknown') return 'No balance has been read from this panel yet.';
  const parts: string[] = [];
  if (runway.failingSince) parts.push(`Your requests there have failed for lack of balance since ${relative(runway.failingSince)}.`);
  if (runway.perDayUsd > 0) parts.push(`Your accounts spend about ${balance(runway.perDayUsd)} a day there (${runway.basis === '24h' ? 'the last 24 hours, faster than the 7-day average' : 'the 7-day average'}).`);
  else parts.push('None of your accounts spent anything there in the last 7 days.');
  if (runway.estimateUsd !== null) parts.push(`Balance worth ${balance(runway.balanceUsd)} when last read ${relative(runway.balanceAt)}${runway.spentSinceUsd >= 0.01 ? `, about ${balance(runway.estimateUsd)} now` : ''}.`);
  if (runway.stale) parts.push('The sign-in is failing, so that balance is an old reading.');
  if (runway.unknownCostRequests) parts.push(`${runway.unknownCostRequests.toLocaleString('en-US')} requests with no known cost are not counted, so it may run out sooner.`);
  return parts.join(' ');
}

/** How long a provider's balance lasts, coloured when it is time to top up. */
export function RunwayNote({ runway, loading = false }: { runway: Runway | undefined; loading?: boolean }) {
  if (!runway) return <small className="pd-runway muted">{loading ? '…' : ''}</small>;
  return <small className={`pd-runway ${tones[runway.status]}`} title={runwayDetail(runway)}>{runwayText(runway)}</small>;
}

/** Providers whose balance needs a top-up soon. */
export const runwayNeedsTopUp = (runway: Runway | undefined) => runway !== undefined && (runway.status === 'empty' || runway.status === 'critical' || runway.status === 'low');
