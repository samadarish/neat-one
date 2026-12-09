import { PRICE_MOVE_PCT, PRICE_WINDOW_MS, type ChannelShare, type Currency, type GroupModelPrice, type KeyPrice, type PriceComponents, type PriceMove, type PriceWindow, type ProviderKey } from '@kineticrouter/portal-contract/upstreams';
import { amount, count, dateTime, multiplier, percent } from './format';

/**
 * Words for what requests really paid: the 4-hour window a price is the
 * average of, the seller multiplier on marketplace panels (a6api), a move of
 * the 4-hour average, and the channels and keys behind a price. Prices in the
 * contract are raw panel units; a `Show` turns them into the page's view.
 */

/** Shows a raw panel amount in the page's view: × a scale, in a currency. */
export type Show = (raw: number | undefined) => string;
export const shower = (currency: Currency, scale: number): Show => raw => amount(raw === undefined ? undefined : raw * scale, currency);

/** A multiplier, or "×—" when it is not known (the official price is unknown). */
export const times = (value: number | null | undefined) => value === null || value === undefined ? '×—' : multiplier(value);

const plural = (value: number, word: string) => `${count(value)} ${word}${value === 1 ? '' : 's'}`;

/** The window reached back past 4 hours, because those held too few requests. */
export function reachedBack(window: PriceWindow): boolean {
  return Date.parse(window.to) - Date.parse(window.from) > PRICE_WINDOW_MS + 1000;
}

/**
 * For a badge: "last 4h"; "since 03 Dec, 09:13" when the 4 hours held too few
 * requests and the window reached back further; "as of 03 Dec, 14:05" when the
 * newest request is more than 4 hours older than the sync.
 */
export function windowLabel(window: PriceWindow): string {
  if (window.stale) return `as of ${dateTime(window.to)}`;
  return reachedBack(window) ? `since ${dateTime(window.from)}` : 'last 4h';
}

/** For a sentence: "the last 4 hours", "the 4 hours to 03 Dec, 14:05", or "02 Dec, 10:00 to 03 Dec, 14:05". */
export function windowSpan(window: PriceWindow): string {
  if (reachedBack(window)) return `${dateTime(window.from)} to ${dateTime(window.to)}`;
  return window.stale ? `the 4 hours to ${dateTime(window.to)}` : 'the last 4 hours';
}

/** "Average of the last 4 hours, 127 requests", or how a fitted price used them. */
export function windowSentence(window: PriceWindow): string {
  const requests = plural(window.requests, 'request');
  const left = window.leftOut ? ` (${count(window.leftOut)} left out: their own price did not explain their charge)` : '';
  if (reachedBack(window)) return `${window.method === 'fit' ? 'Fitted to' : 'Average of'} ${requests} from ${windowSpan(window)}, since the last 4 hours held too few${left}`;
  return window.method === 'fit' ? `Fitted to ${requests} of ${windowSpan(window)}${left}` : `Average of ${windowSpan(window)}, ${requests}${left}`;
}

/** "paid ×0.016" and, when requests paid different multipliers, "×0.004 – ×0.024". */
export function sellerText(seller: NonNullable<GroupModelPrice['seller']> | NonNullable<KeyPrice['seller']>): { average: string; range: string | null } {
  const range = seller.min !== null && seller.max !== null && seller.min !== seller.max ? `${times(seller.min)} – ${times(seller.max)}` : null;
  return { average: times(seller.average), range };
}

/**
 * The hover on "paid ×…": the window, how many channels served it, the
 * official price the multipliers apply to (in the panel's own unit) and the
 * group's own multiplier, which is separate and unchanged.
 */
export function sellerTitle(price: Pick<GroupModelPrice, 'seller' | 'window'>, groupMultiplier: number | null | undefined, showListed: Show): string {
  const seller = price.seller!;
  const head = price.window ? windowSentence(price.window) : `Average of the last 4 hours, ${plural(seller.requests, 'request')}`;
  const channels = plural(seller.channels.length, 'channel');
  // A window that reached back or left requests out already ends in a clause of its own: the channels get their own sentence.
  const plain = !price.window || (!reachedBack(price.window) && !price.window.leftOut);
  const lead = plain ? `${head} on ${channels}.` : `${head}. Served by ${channels}.`;
  const official = seller.official
    ? `Official price ${showListed(seller.official.input)}${seller.official.output !== undefined ? ` / ${showListed(seller.official.output)}` : ''}${seller.officialFrom === 'catalog' ? ', from your catalog' : ''}.`
    : 'Official price not known, so no multiplier.';
  return `${lead} ${official}${groupMultiplier === null || groupMultiplier === undefined ? '' : ` Group multiplier ${multiplier(groupMultiplier)}.`}`;
}

/** A price whose cost is not known because nobody has paid it yet (a marketplace's placeholder list): nothing was paid to show. */
export const unpaid = (price: { listedOnly?: true; real?: PriceComponents | null }) => Boolean(price.listedOnly) && price.real === null;

/**
 * The move to mark under a model's name: the price's own (its logs show one
 * key), else the largest of its keys' moves, with that key.
 */
export function shownMove(price: Pick<GroupModelPrice, 'move' | 'byKey'>): { move: PriceMove; key: KeyPrice | null } | undefined {
  if (price.move) return { move: price.move, key: null };
  const keyed = (price.byKey ?? []).filter((entry): entry is KeyPrice & { move: PriceMove } => Boolean(entry.move))
    .sort((left, right) => Math.abs(movePct(right.move).pct) - Math.abs(movePct(left.move).pct))[0];
  return keyed ? { move: keyed.move, key: keyed } : undefined;
}

/** A channel as the panel names it: "Channel 5760", its name, or both. */
export function channelName(channel: Pick<ChannelShare, 'id' | 'name'>): string {
  if (channel.name && channel.id && !channel.name.includes(channel.id)) return `${channel.name} · #${channel.id}`;
  return channel.name ?? (channel.id ? `Channel ${channel.id}` : 'Channel not named');
}

/** A provider key as the panel names it; its id when it has no name. Never the key itself. */
export function keyName(key: Pick<KeyPrice | ProviderKey, 'key' | 'name'>): string {
  return key.name ?? `Key ${key.key}`;
}

/** Input / output per 1M, or the per-call price. */
export function pricePair(prices: PriceComponents | null | undefined, show: Show): string {
  if (!prices) return '—';
  if (prices.perRequest !== undefined) return `${show(prices.perRequest)} per call`;
  return `${show(prices.input)} / ${show(prices.output)}`;
}

/** Cache prices, for a hover: "cache read $0.0048 · cache write $0.06", or nothing. */
export function cacheText(prices: PriceComponents, show: Show): string {
  return [prices.cacheRead !== undefined && `cache read ${show(prices.cacheRead)}`, prices.cacheWrite !== undefined && `cache write ${show(prices.cacheWrite)}`].filter(Boolean).join(' · ');
}

const moved = (pct: number) => Math.abs(pct) >= PRICE_MOVE_PCT - 1e-9;
const PART_NAMES = { input: 'input', perRequest: 'per call', output: 'output' } as const;

/** The part a move is measured on: input, else the per-call price, else output (as the engine measures it). */
function movePart(move: Pick<PriceMove, 'from' | 'to'>): keyof typeof PART_NAMES | undefined {
  return (['input', 'perRequest', 'output'] as const).find(part => (move.from[part] ?? 0) > 0 && move.to[part] !== undefined);
}

/** The signed % worth showing: the price's when it moved PRICE_MOVE_PCT or more, else the seller multiplier's. */
export function movePct(move: Pick<PriceMove, 'changePct' | 'multiplier'>): { pct: number; of: 'price' | 'multiplier' } {
  if (!moved(move.changePct) && move.multiplier && moved(move.multiplier.changePct)) return { pct: move.multiplier.changePct, of: 'multiplier' };
  return { pct: move.changePct, of: 'price' };
}

/** Under a model's name: "4h average +15.2%", or "Seller multiplier +12.0%" when only that moved. */
export function moveLabel(move: PriceMove): string {
  const { pct, of } = movePct(move);
  return `${of === 'price' ? '4h average' : 'Seller multiplier'} ${percent(pct)}`;
}

/** What moved, in a sentence: the base part before and after, per 1M, the requests on each side, and the seller multiplier. */
export function moveDetail(move: Pick<PriceMove, 'from' | 'to' | 'multiplier' | 'requests'>, show: Show): string {
  const part = movePart(move);
  const price = part ? `${PART_NAMES[part]} ${show(move.from[part])} → ${show(move.to[part])}${part === 'perRequest' ? '' : ' per 1M'}` : 'the price';
  const seller = move.multiplier ? ` Seller multiplier ${times(move.multiplier.from)} → ${times(move.multiplier.to)} (${percent(move.multiplier.changePct)}).` : '';
  return `Average of what requests paid: ${price}, ${plural(move.requests.before, 'request')} before, ${count(move.requests.after)} after.${seller}`;
}

/** The hover on a move: which 4 hours against which (clock-aligned, as Price changes records them), then what moved. */
export function moveTitle(move: PriceMove, show: Show): string {
  return `The 4 hours from ${dateTime(move.at)} against the previous 4 hours with requests. ${moveDetail(move, show)}`;
}
