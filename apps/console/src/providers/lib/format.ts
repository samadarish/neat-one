import type { Currency, Funding, Money, PriceComponents } from '@kineticrouter/portal-contract/upstreams';

/** Prices per 1M tokens: two decimals from $1, three significant digits below, so $0.0845 stays legible. */
export function usd(value: number | null | undefined): string {
  return amount(value, 'USD');
}

/** An amount in $ or ¥, by the same rules. */
export function amount(value: number | null | undefined, currency: Currency): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = symbol(currency);
  if (value === 0) return `${sign}0`;
  const abs = Math.abs(value);
  let text = abs >= 1
    ? abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: abs >= 100 ? 2 : 3 })
    : abs.toLocaleString('en-US', { maximumSignificantDigits: 3 });
  // Cents always show two places: $0.80, not $0.8.
  if (/^0\.\d$/.test(text)) text += '0';
  return `${value < 0 ? '−' : ''}${sign}${text}`;
}

export function symbol(currency: Currency): string {
  return currency === 'CNY' ? '¥' : '$';
}

/** Totals such as revenue and balances: always two decimals. */
export function balance(value: number | null | undefined, currency: Currency = 'USD'): string {
  if (value === null || value === undefined) return '—';
  return `${value < 0 ? '−' : ''}${symbol(currency)}${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function money(value: Money): string {
  return `${symbol(value.currency)}${value.amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/** “$0.146 per $1”: what one unit of panel balance really cost. */
export function fundingLabel(funding: Funding, usdPerUnit: number): string {
  return `${usd(usdPerUnit)} per ${symbol(funding.unit)}1`;
}

/** “$5 → $33” for one purchase. */
export function purchaseLabel(purchase: Funding['purchases'][number], unit: Currency): string {
  return `${money(purchase.paid)} → ${symbol(unit)}${purchase.received.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

export function multiplier(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `×${Number(value.toPrecision(4))}`;
}

export function percent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(1)}%`;
}

export function count(value: number): string {
  return value.toLocaleString('en-US');
}

export function relative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** “Not served there: <the panel's words>, 5 Dec”: a test found the provider does not serve the model in that group. */
export function notServedText(notServed: { at: string; message: string }): string {
  const day = new Date(notServed.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return `Not served there: ${notServed.message.replace(/[.!]+$/, '')}, ${day}`;
}

/**
 * “a6api’s cost not known yet”, “a6api’s and Lumen API’s costs not known yet”:
 * the providers serving a model whose cost is not known, said instead of a
 * cost or margin that would leave them out. `accounts`: some of its traffic
 * goes through accounts with no known provider (“Cost of accounts with no
 * known provider not known yet”).
 */
export function unknownCostText(names: string[], accounts = false): string {
  const and = (items: string[]) => items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0] ?? '';
  if (accounts) return names.length ? `Costs of ${and([...names, 'accounts with no known provider'])} not known yet` : 'Cost of accounts with no known provider not known yet';
  const owned = names.map(name => `${name}’s`);
  return `${owned.length ? and(owned) : 'A provider’s'} ${owned.length > 1 ? 'costs' : 'cost'} not known yet`;
}

export type PriceView = 'listed' | 'real';
export type Component = 'blended' | 'input' | 'output';

export function componentValue(prices: PriceComponents | null | undefined, component: Component, blend: { input: number; output: number }): number | null {
  if (!prices) return null;
  if (component === 'input') return prices.input ?? null;
  if (component === 'output') return prices.output ?? null;
  if (prices.input === undefined || prices.output === undefined) return null;
  return (prices.input * blend.input + prices.output * blend.output) / (blend.input + blend.output);
}

export function marginTone(value: number | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (value === null) return 'neutral';
  if (value < 0) return 'danger';
  if (value < 20) return 'warning';
  return 'success';
}
