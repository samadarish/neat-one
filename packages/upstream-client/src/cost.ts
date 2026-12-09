import type { Funding, Money, PriceComponents, SellPrice } from '@kineticrouter/portal-contract/upstreams';
import { tidy } from './units.js';

export function toUsd(money: Money, usdPerCny: number): number {
  return money.currency === 'CNY' ? money.amount / usdPerCny : money.amount;
}

/**
 * Real USD paid for one unit of panel balance, as the panel shows it ($1 or ¥1).
 * `average` pools every purchase: $5→$33 twice and $20→$140 is $30 for $206.
 * `latest` uses only the newest purchase, for when the deal has changed.
 */
export function usdPerUnit(funding: Funding, usdPerCny: number): number {
  const purchases = funding.basis === 'latest' ? latestPurchase(funding) : funding.purchases;
  let paid = 0, received = 0;
  for (const purchase of purchases) { paid += toUsd(purchase.paid, usdPerCny); received += purchase.received; }
  return received > 0 ? tidy(paid / received) : 0;
}

function latestPurchase(funding: Funding) {
  if (!funding.purchases.length) return [];
  const dated = funding.purchases.filter(purchase => purchase.at);
  if (!dated.length) return [funding.purchases.at(-1)!];
  return [dated.reduce((latest, purchase) => purchase.at! > latest.at! ? purchase : latest)];
}

/**
 * Real USD per raw panel unit: what every listed and derived price is multiplied
 * by. A New API panel showing ¥ at 7.3 per internal dollar shows ¥7.30 for each
 * raw unit, so a raw unit costs 7.3 shown units.
 */
export function usdPerRawUnit(funding: Funding, usdPerCny: number): number {
  return tidy(usdPerUnit(funding, usdPerCny) * funding.unitsPerRawUnit);
}

/** USD you earn for each balance dollar a customer spends: $15 for 200 credits is $0.075. */
export function revenuePerCredit(sell: SellPrice, usdPerCny: number): number {
  return sell.credits > 0 ? tidy(toUsd(sell.paid, usdPerCny) / sell.credits) : 0;
}

/** Every component × one factor: listed raw units → real USD, or credits → revenue. */
export function scalePrices(prices: PriceComponents | null, factor: number): PriceComponents | null {
  if (!prices) return null;
  const scaled: PriceComponents = {};
  for (const [key, value] of Object.entries(prices) as Array<[keyof PriceComponents, number | undefined]>) {
    if (value !== undefined) scaled[key] = tidy(value * factor);
  }
  return scaled;
}

/** Listed raw-unit prices × what a raw unit really cost. */
export function realCost(listed: PriceComponents | null, usdPerRaw: number): PriceComponents | null {
  return scalePrices(listed, usdPerRaw);
}

/** Margin as a percentage of revenue; negative when it costs more than it earns. */
export function marginPct(revenue: number | null | undefined, cost: number | null | undefined): number | null {
  if (revenue === null || revenue === undefined || cost === null || cost === undefined || revenue <= 0) return null;
  return Math.round(((revenue - cost) / revenue) * 1000) / 10;
}
