import { resolveProviderIconKind } from '@kineticrouter/brand-ui';
import type { LiveTraffic, LiveTrafficError, LiveTrafficRequest } from '@kineticrouter/portal-contract';

export type ProviderId = 'openai' | 'anthropic' | 'grok' | 'gemini' | 'minimax' | 'deepseek' | 'zhipu' | 'moonshot' | 'meta' | 'other';

export const PROVIDER_NAMES: Record<ProviderId, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', grok: 'Grok', gemini: 'Gemini', minimax: 'MiniMax',
  deepseek: 'DeepSeek', zhipu: 'Zhipu', moonshot: 'Moonshot', meta: 'Meta', other: 'Other',
};

/** The provider a model belongs to, by the same rules the console's provider icons use. Claude models are Anthropic's. */
export function providerOf(model: string): ProviderId {
  const kind = resolveProviderIconKind({ model });
  if (kind === 'claude') return 'anthropic';
  return kind === 'unknown' ? 'other' : kind;
}

export type LiveStats = {
  concurrent: number;
  requestsPerMinute: number;
  firstTokenMs: number | null;
  latencyMs: number | null;
  outputPerSecond: number;
  /** Percent of eligible input read from cache, as the Usage page computes it. */
  cacheHitRate: number | null;
  /** Null when this account cannot see failed requests. */
  errors: number | null;
};

const MINUTE = 60_000;
const FIVE_MINUTES = 5 * MINUTE;

/** Milliseconds between a record and the snapshot, measured on the server's clock. */
export function ageOf(createdAt: string, snapshot: Pick<LiveTraffic, 'generatedAt'>): number {
  const age = Date.parse(snapshot.generatedAt) - Date.parse(createdAt);
  return Number.isFinite(age) ? Math.max(0, age) : Infinity;
}

const average = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** Every figure is the requests' own, read from the snapshot; none comes from the animation. */
export function liveStats(snapshot: LiveTraffic): LiveStats {
  const within = (createdAt: string, window: number) => ageOf(createdAt, snapshot) <= window;
  const lastMinute = snapshot.requests.filter(request => within(request.createdAt, MINUTE));
  const lastFive = snapshot.requests.filter(request => within(request.createdAt, FIVE_MINUTES));
  const failedLastMinute = snapshot.errors?.filter(error => within(error.createdAt, MINUTE)).length ?? 0;
  const eligible = lastFive.reduce((sum, request) => sum + request.inputTokens + request.cacheReadTokens + request.cacheCreationTokens, 0);
  const read = lastFive.reduce((sum, request) => sum + request.cacheReadTokens, 0);
  return {
    concurrent: snapshot.keys.reduce((sum, key) => sum + key.running, 0),
    requestsPerMinute: lastMinute.length + failedLastMinute,
    firstTokenMs: average(lastFive.flatMap(request => request.firstTokenMs === undefined ? [] : [request.firstTokenMs])),
    latencyMs: average(lastFive.flatMap(request => request.durationMs === undefined ? [] : [request.durationMs])),
    outputPerSecond: lastMinute.reduce((sum, request) => sum + request.outputTokens, 0) / 60,
    cacheHitRate: eligible > 0 ? (read / eligible) * 100 : null,
    errors: snapshot.errors ? snapshot.errors.filter(error => within(error.createdAt, FIVE_MINUTES)).length : null,
  };
}

/** Per-provider figures for the labels beside each provider. */
export function providerStats(snapshot: LiveTraffic, provider: ProviderId) {
  const recent = snapshot.requests.filter(request => providerOf(request.model) === provider);
  const lastMinute = recent.filter(request => ageOf(request.createdAt, snapshot) <= MINUTE);
  return {
    outputPerSecond: lastMinute.reduce((sum, request) => sum + request.outputTokens, 0) / 60,
    firstTokenMs: average(recent.filter(request => ageOf(request.createdAt, snapshot) <= FIVE_MINUTES).flatMap(request => request.firstTokenMs === undefined ? [] : [request.firstTokenMs])),
  };
}

/** A short, plain reason for a failed request. The upstream message is never shown. */
export function errorReason(error: Pick<LiveTrafficError, 'statusCode'>): string {
  const status = error.statusCode;
  if (status === 401) return 'Invalid API key';
  if (status === 429) return 'Rate limited';
  if (status === 408 || status === 504) return 'Timed out';
  if (status >= 500) return 'Upstream error';
  return 'Rejected';
}

/** Whether kineticRouter turned the request away itself, before any provider saw it. */
export function failedAtRouter(error: Pick<LiveTrafficError, 'statusCode' | 'category'>): boolean {
  if ([401, 402, 403].includes(error.statusCode)) return true;
  return error.statusCode === 429 && /concurren|quota|balance/i.test(error.category);
}

/** Two letters for an API key's tile: the initials of a two-part name, otherwise its first two characters. */
export function initials(name: string): string {
  const parts = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const [first = '', second = ''] = parts;
  const letters = parts.length > 1 ? `${first.charAt(0)}${second.charAt(0)}` : first.slice(0, 2);
  return (letters || '?').toUpperCase();
}

/** Total prompt size of a request: fresh input plus what was read from or written to cache. */
export const promptTokens = (request: Pick<LiveTrafficRequest, 'inputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'>) =>
  request.inputTokens + request.cacheReadTokens + request.cacheCreationTokens;

/** Share of a request's prompt that came from cache, as a fraction. */
export const cacheShare = (request: Pick<LiveTrafficRequest, 'inputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'>) => {
  const total = promptTokens(request);
  return total > 0 ? request.cacheReadTokens / total : 0;
};
