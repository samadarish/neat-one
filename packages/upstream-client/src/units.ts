/** New API and One API: 500,000 quota is one quota dollar. */
export const QUOTA_PER_UNIT = 500_000;
/** New API / One API model ratio 1 = $0.002 per 1K tokens = $2 per 1M tokens. */
export const USD_PER_1M_AT_RATIO_1 = 2;
export const TOKENS_PER_PRICE_UNIT = 1_000_000;

/** Six significant digits: enough for sub-cent prices, without float noise like 0.30000000000000004. */
export function tidy(value: number): number {
  if (!Number.isFinite(value)) return value;
  if (value === 0) return 0;
  return Number(value.toPrecision(6));
}

export function finite(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : undefined;
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}
