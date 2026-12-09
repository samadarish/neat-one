import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { AlertTriangle, Ban, CheckCircle2, CircleDashed, FileSearch, LoaderCircle, ScrollText, Server } from 'lucide-react';
import { NOT_SERVED_DAYS, platformLabels, type CompareSource, type GroupModelPrice, type Platform, type PriceComponents, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Badge } from '../../components/Ui';
import { count, dateTime, marginTone, notServedText, percent, relative } from '../lib/format';
import { windowLabel, windowSentence } from '../lib/paid';

export function PlatformBadge({ platform }: { platform: Platform }) {
  return <span className={`pd-platform pd-platform-${platform}`}>{platformLabels[platform]}</span>;
}

export function SyncBadge({ upstream }: { upstream: Upstream }) {
  if (upstream.syncing) return <Badge tone="info"><LoaderCircle className="spin" size={12} /> Syncing</Badge>;
  if (upstream.lastSync.status === 'error') return <span title={upstream.lastSync.message ?? undefined}><Badge tone="danger"><AlertTriangle size={12} /> Failed {relative(upstream.lastSync.at)}</Badge></span>;
  if (upstream.lastSync.status === 'never') return <Badge><CircleDashed size={12} /> Not synced</Badge>;
  return <Badge tone="success"><CheckCircle2 size={12} /> {relative(upstream.lastSync.at)}</Badge>;
}

/** “6.0% more” or “5.0% less”: how far a panel's logs charge from its price list. */
export function chargedGap(diffPct: number): string {
  return `${Math.abs(diffPct).toFixed(1)}% ${diffPct > 0 ? 'more' : 'less'}`;
}

/** What a panel's logs charge against its price list, to follow “its logs”: a percentage, or for a price the list shows as free, that they charge at all. */
export function chargedAgainstList(diffPct: number | null): string {
  return diffPct === null ? 'charge for it although its price list shows it as free' : `charge ${chargedGap(diffPct)} than its price list`;
}

const PART_NAMES: Record<keyof PriceComponents, string> = { input: 'input', output: 'output', cacheRead: 'cache read', cacheWrite: 'cache write', perRequest: 'per-call' };
/** “The logs cannot show the output price yet, …”: parts of a charged price that are unknown, or nothing. */
export function unknownParts(unknown: Array<keyof PriceComponents> | undefined): string {
  if (!unknown?.length) return '';
  return `The logs cannot show the ${unknown.map(key => PART_NAMES[key]).join(' and ')} price yet, so ${unknown.length === 1 ? 'it is' : 'they are'} unknown.`;
}

/**
 * A price that changed inside the last 4 hours to what the list shows
 * (`charged.listedSince`): the list is right, and costs use the average until
 * the earlier requests leave the 4 hours.
 */
export function changedToListTitle(listedSince: string): string {
  return `The price changed on ${dateTime(listedSince)}, and the requests since then pay the listed price. Costs use the average of what the last 4 hours paid, so they reach the new price once the earlier requests leave those 4 hours.`;
}

/** What a “Charged … vs list” badge says on hover. */
export function chargedTitle(price: Pick<GroupModelPrice, 'charged' | 'logCheck'>): string {
  if (!price.charged) return '';
  if (price.charged.listedSince) return changedToListTitle(price.charged.listedSince);
  const requests = price.logCheck?.samples ?? price.charged.samples;
  const unknown = unknownParts(price.charged.unknown);
  return `The panel's logs ${chargedAgainstList(price.charged.diffPct)}, across ${requests} request${requests === 1 ? '' : 's'}. Costs and margins use what the logs charge.${unknown ? ` ${unknown}` : ''}`;
}

/** The words for a listed price no request has confirmed yet, and for one on a marketplace that is not used as a cost. */
export const LISTED_ONLY = 'Listed only, not confirmed';
export const NO_REQUESTS_YET = 'No requests yet';

const requestCount = (value: number) => `${count(value)} request${value === 1 ? '' : 's'}`;

/**
 * A listed price real requests made at it agreed with (within 2%):
 * “Listed · confirmed by test” when one of them was a price test, else
 * “Listed · confirmed by 3 requests”.
 */
export function confirmedLabel(check: NonNullable<GroupModelPrice['logCheck']>): string {
  return check.tests ? 'Listed · confirmed by test' : `Listed · confirmed by ${requestCount(check.samples)}`;
}

/** Its hover: “apikl's logs charged this listed price on 3 requests, the newest on 05 Dec, 16:40.” */
export function confirmedTitle(check: NonNullable<GroupModelPrice['logCheck']>, upstreamName?: string, newestFallback?: string): string {
  const newest = check.newestAt ?? newestFallback;
  const tests = check.tests ? `, including ${check.tests === 1 ? 'a price test' : `${count(check.tests)} price tests`}` : '';
  return `${upstreamName ? `${upstreamName}'s` : "The panel's"} logs charged this listed price on ${requestCount(check.samples)}${tests}${newest ? `, the newest on ${dateTime(newest)}` : ''}.`;
}

/**
 * Why a listed price is not confirmed: its listing changed and too few
 * requests since checked it, or too few have yet. The change is dated by the
 * sync that first saw it (`listedChangedAt`): syncs are manual, so the panel
 * may have changed it earlier.
 */
export function listedOnlyTitle(price: Pick<GroupModelPrice, 'listedChangedAt'>): string {
  return price.listedChangedAt
    ? `The listed price changed: a sync first saw the new one on ${dateTime(price.listedChangedAt)}. Too few requests since (3 are needed, or a price test) to confirm it. Costs use it as listed.`
    : 'No billed request has confirmed this listed price yet: fewer than 3 in the last 4 hours, and no price test. Costs use it as listed.';
}

/**
 * What a Compare prices cell's value is, for its hover. “Confirmed” only for
 * a listed price requests made at it agreed with (`confirmed`); a marketplace
 * cell, and one whose price changed to the list inside the window
 * (`listedSince`), is what requests paid.
 */
export function compareSourceWords(source: Pick<CompareSource, 'source' | 'marketplace' | 'listedOnly' | 'confirmed' | 'listedSince'>): string {
  if (source.source === 'usage_logs') return 'worked out from usage logs';
  if (source.source !== 'pricing_api') return 'missing';
  if (source.listedOnly) return 'listed only, not confirmed';
  if (source.marketplace) return 'average of what your requests paid in the last 4 hours (its price list is a placeholder)';
  if (source.confirmed) return 'listed, confirmed by its logs';
  if (source.listedSince) return `average of what your requests paid in the last 4 hours (the price changed to the listed one on ${dateTime(source.listedSince)})`;
  return 'listed';
}

/** What the source badge needs of a price. Everything past the first four is optional, so a server without them shows the badge as before. */
export type SourcePrice = Pick<GroupModelPrice, 'source' | 'derivation' | 'logCheck' | 'charged' | 'listedOnly' | 'window' | 'seller'> & Partial<Pick<GroupModelPrice, 'real' | 'notServed' | 'listedChangedAt'>>;

/**
 * Where a price came from, in a few words; derived prices say how sure they
 * are, and a listed price its own logs disagree with says what they charge
 * (an over-charge, or a charge for what the list shows as free, in danger; an
 * under-charge as a warning). A price worked out from what the last 4 hours
 * of requests paid says so (“From your logs · last 4h”, or “as of” the newest
 * request when that is more than 4 hours old); on a marketplace panel that is
 * every price with requests, since its list is a placeholder. A listed price
 * requests made at it agree with is “Listed · confirmed by test” or “by N
 * requests” (the hover names the provider when `upstreamName` is given); one
 * no request has confirmed is “Listed only, not confirmed” (and says when its
 * listing changed, if that is why), and on a marketplace, where it is not used
 * as a cost, “No requests yet”.
 */
export function SourceBadge({ price, onOpen, upstreamName }: { price: SourcePrice; onOpen?: () => void; upstreamName?: string }) {
  const derivation = price.derivation;
  const charged = price.charged;
  const window = price.window;
  // A marketplace price with requests is what they paid, whatever the placeholder list says.
  const paid = Boolean(price.seller && window && !price.listedOnly);
  let body: ReactNode;
  let title: string | undefined;
  let tone: 'danger' | 'warning' | 'neutral' | 'info';
  // Whether the badge's own words already say when (the window); otherwise an old window gets an “as of” line.
  let dated = false;
  if (price.notServed) {
    // A test request found the panel does not serve it here: not a missing price, and not offered.
    body = <><Ban size={12} /> Not served there</>;
    title = `${notServedText(price.notServed)}. Not offered for tests or as a source until a sync shows it served, or for ${NOT_SERVED_DAYS} days.`;
    tone = 'warning';
    dated = true;
  } else if (price.listedOnly && price.real === null) {
    body = <><CircleDashed size={12} /> {NO_REQUESTS_YET}</>;
    title = `${LISTED_ONLY}. This panel is a marketplace: its price list is a placeholder, so this price is not used as a cost until one of your requests pays it.`;
    tone = 'warning';
  } else if (price.listedOnly) {
    body = <><Server size={12} /> {LISTED_ONLY}</>;
    title = listedOnlyTitle(price);
    tone = 'neutral';
  } else if (paid) {
    body = <><ScrollText size={12} /> From your logs · {windowLabel(window!)}</>;
    title = `${windowSentence(window!)}, each part weighted by its tokens. Every request on this marketplace can cost a different amount, so costs use the average.${charged?.unknown?.length ? ` ${unknownParts(charged.unknown)}` : ''}`;
    tone = 'info';
    dated = true;
  } else if (charged?.listedSince) {
    // The list is right: the price changed to it inside the window. Not a disagreement.
    body = <><ScrollText size={12} /> From your logs · {window ? windowLabel(window) : 'last 4h'}</>;
    title = `${changedToListTitle(charged.listedSince)}${window ? ` ${windowSentence(window)}.` : ''}`;
    tone = 'info';
    dated = Boolean(window);
  } else if (charged) {
    body = <><AlertTriangle size={12} /> {charged.diffPct === null ? 'Charged, listed free' : `Charged ${percent(charged.diffPct)} vs list`}</>;
    title = `${chargedTitle(price)}${window ? ` ${windowSentence(window)}.` : ''}`;
    tone = charged.diffPct === null || charged.diffPct > 0 ? 'danger' : 'warning';
  } else if (price.source === 'pricing_api') {
    // Confirmed: requests made at this listed price agreed with it. A server from before `listedOnly` may send neither.
    body = price.logCheck ? <><CheckCircle2 size={12} /> {confirmedLabel(price.logCheck)}</> : <><Server size={12} /> Listed</>;
    if (price.logCheck) title = confirmedTitle(price.logCheck, upstreamName, window?.to);
    tone = 'neutral';
    dated = true;
  } else if (price.source === 'missing' || !derivation || derivation.method === 'insufficient') {
    const more = derivation && derivation.method === 'insufficient' && derivation.samples > 0 ? `needs ${Math.max(1, derivation.needed - derivation.samples)} more log${derivation.needed - derivation.samples === 1 ? '' : 's'}` : 'no logs yet';
    body = <><CircleDashed size={12} /> Missing · {more}</>;
    tone = 'warning';
    dated = true;
  } else {
    const average = window?.method === 'average' && !derivation.fromTest;
    const label = derivation.fromTest ? `From test requests (${derivation.samples})` : average ? `From your logs · ${windowLabel(window!)}` : derivation.method === 'least_squares' ? `Fitted to ${derivation.samples} logs` : derivation.method === 'log_costs' ? `From ${derivation.samples} log costs` : `From ${derivation.samples} log factors`;
    const error = derivation.maxErrorPct > 0.05 ? `±${derivation.maxErrorPct}%` : '';
    body = <><ScrollText size={12} /> {label}{error && !average ? ` · ${error}` : ''}</>;
    if (window) title = `${windowSentence(window)}${error ? `, each within ${error} of its charge` : ''}.`;
    tone = 'info';
    dated = average;
  }
  const badge = <span className={`pd-source pd-source-${tone}`} title={title}>{body}</span>;
  return <span className="pd-source-wrap">
    {onOpen && (charged || (price.source !== 'pricing_api' && !price.listedOnly)) ? <button className="pd-source-button" onClick={onOpen} title={paid ? 'See what the requests paid' : charged?.listedSince ? 'See the listed price, the average, and the requests' : charged ? 'See the listed price, what the logs charge, and the requests' : 'See how this price was worked out'}>{badge}<FileSearch size={13} /></button> : badge}
    {window?.stale && !dated && <small className="pd-muted pd-source-asof" title={windowSentence(window)}>as of {dateTime(window.to)}</small>}
  </span>;
}

export function MarginBadge({ value }: { value: number | null }) {
  if (value === null) return <span className="pd-muted">—</span>;
  return <Badge tone={marginTone(value)}>{percent(value)}</Badge>;
}

/** Tabs within one page, with arrow-key movement as in the console's Metrics tabs. */
export function StateTabs<T extends string>({ value, items, onChange, label }: { value: T; items: Array<{ id: NoInfer<T>; label: string; count?: number }>; onChange(value: NoInfer<T>): void; label: string }) {
  const listRef = useRef<HTMLDivElement>(null);
  const keydown = (event: KeyboardEvent) => {
    const index = items.findIndex(item => item.id === value);
    const next = event.key === 'ArrowRight' ? (index + 1) % items.length : event.key === 'ArrowLeft' ? (index - 1 + items.length) % items.length : -1;
    if (next < 0) return;
    event.preventDefault();
    onChange(items[next]!.id);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
  };
  return <div ref={listRef} className="pd-tabs" role="tablist" aria-label={label} onKeyDown={keydown}>
    {items.map(item => <button key={item.id} role="tab" aria-selected={item.id === value} tabIndex={item.id === value ? 0 : -1} className={`pd-tab${item.id === value ? ' active' : ''}`} onClick={() => onChange(item.id)}>
      {item.label}{item.count !== undefined && <span className="pd-tab-count">{item.count}</span>}
    </button>)}
  </div>;
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ id: NoInfer<T>; label: string; disabled?: boolean; title?: string }>; onChange(value: NoInfer<T>): void; label: string }) {
  return <div className="pd-segmented" role="radiogroup" aria-label={label}>
    {options.map(option => <button key={option.id} type="button" role="radio" aria-checked={option.id === value} disabled={option.disabled} title={option.title} className={option.id === value ? 'active' : ''} onClick={() => onChange(option.id)}>{option.label}</button>)}
  </div>;
}
