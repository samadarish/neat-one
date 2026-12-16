import type { ErrorKind, HealthReason, HealthReport, HealthRow, HealthStatus, HealthStrip, HealthTotals, HealthWindow, OwnAccount, PriceComponents } from '@kineticrouter/portal-contract/upstreams';
import type { OwnError } from './own.js';
import { errorText } from './error-text.js';
import type { ErrorIssueKind } from '@kineticrouter/portal-contract/upstreams';
import { classifyError } from './errors.js';
import { Samples, isTotal, lastOf, requestCount, requestsOf, speedOf, type Traffic } from './rollup.js';

/**
 * Health of every model in every provider group, from your own Sub2API's
 * traffic: each request and each failure, tied to a provider group through the
 * upstream account that served it. That is what your customers felt, including
 * failures that never reach the provider's own logs (timeouts, CDN errors).
 * Failures your Sub2API retried on another account are counted apart
 * (`retried`): against the account that failed, never in its success rate.
 *
 * Successes come one by one or as 10-minute totals (rollup.ts): counts and
 * token sums are the same either way; percentiles are exact from requests and
 * within one histogram bin from totals; a total counts in a window or a strip
 * bucket by its start, and its newest request (`lastAt`) is the last success.
 * Failures always come one by one.
 */
export const HEALTH_WINDOWS: Record<HealthWindow, { span: number }> = { '24h': { span: 86_400_000 }, '7d': { span: 7 * 86_400_000 } };
const WEEK = 7 * 86_400_000;

/** The three short runs every row shows, whatever the window. */
const STRIPS = { live: { span: 2 * 3_600_000, count: 12 }, day: { span: 86_400_000, count: 12 }, week: { span: WEEK, count: 7 } } as const;

/** Thresholds, in one place. */
const RULES = {
  /** At least this many failures in a row, and no success for this long: down. */
  failStreak: 5, quietMs: 30 * 60_000,
  downBelowPct: 80, degradedBelowPct: 98, rateLimitedFromPct: 3,
  /** TTFT this many times the fastest source of the same model (and at least 500 ms slower). */
  slowRatio: 2, slowMinMs: 500, minTtftSamples: 20,
  /** Cache hit this many points below other providers of the same model, where they reach at least 30%. */
  cacheGapPts: 30, cachePeerMinPct: 30, cacheMinPromptTokens: 100_000,
};

export function errorKind(status: number, type = '', message = ''): ErrorKind {
  const text = `${type} ${message}`.toLowerCase();
  if (status === 429 || text.includes('rate limit') || text.includes('rate_limit')) return 'rate_limit';
  if (status === 408 || status === 504 || /timed? ?out|timeout/.test(text)) return 'timeout';
  if (status === 401 || status === 403) return 'auth';
  if (status >= 500) return 'server';
  if (status >= 400) return 'client';
  return 'other';
}

const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p / 100 * sorted.length) - 1))]! : null;
const sortNumbers = (values: number[]) => [...values].sort((left, right) => left - right);
const round1 = (value: number) => Math.round(value * 10) / 10;
const severity: Record<HealthStatus, number> = { down: 0, degraded: 1, healthy: 2, idle: 3 };

export type HealthInput = {
  /** Successful requests: one by one, or 10-minute totals (rollup.ts). */
  usage: Traffic[];
  /** Failed requests your customers got. */
  errors: OwnError[];
  /** Failures your Sub2API retried on another account (OwnSnapshot `retried`). */
  retried?: OwnError[];
  accounts: OwnAccount[];
  window: HealthWindow;
  now: number;
  /** The same model under different names: its catalog id, else a normalised name. */
  key(model: string): { id: string; catalogModelId: string | null };
  /** Every model each provider group lists, so models without traffic are shown too. */
  listed: Array<{ upstreamId: string; upstreamName: string; group: string; model: string }>;
  /** The provider's real USD price per 1M tokens, to put a figure on broken caching. */
  price(upstreamId: string, group: string, keyId: string): PriceComponents | null;
};

type Failure = OwnError & { kind: Exclude<ErrorKind, 'client'> };
type Slot = {
  upstreamId: string; upstreamName: string; group: string | null; keyId: string; catalogModelId: string | null;
  names: Map<string, number>; listedName?: string; ok: Traffic[]; failures: Failure[]; client: number; retried: number; accounts: Set<string>;
  /** The last 7 days, for the uptime strips. */
  weekOk: Traffic[]; weekFailures: Failure[];
};

/** A request's first-token time, or a total's histogram of them. `streamedOnly`: leave out requests known not to be streamed. */
function addTtft(samples: Samples, usage: Traffic, streamedOnly: boolean): void {
  if (streamedOnly && usage.stream === false) return;
  if (isTotal(usage)) samples.addHistogram(usage.ttft);
  else if (usage.firstTokenMs !== undefined) samples.add(usage.firstTokenMs);
}

/** One strip, sent compactly: a start time and a period length, then one array per figure (HealthStrip). */
function strip(slot: Slot, now: number, span: number, count: number): HealthStrip {
  const start = now - span, size = span / count;
  const requests = new Array<number>(count).fill(0), failures = new Array<number>(count).fill(0);
  const ttfts: Array<Samples | undefined> = new Array(count);
  const index = (at: string) => { const time = Date.parse(at); return time < start ? -1 : Math.min(count - 1, Math.floor((time - start) / size)); };
  for (const usage of slot.weekOk) { const at = index(usage.at); if (at < 0) continue; requests[at]! += requestsOf(usage); addTtft(ttfts[at] ??= new Samples(), usage, false); }
  for (const failure of slot.weekFailures) { const at = index(failure.at); if (at >= 0) failures[at]!++; }
  const ttftMs = Array.from({ length: count }, (_, at) => ttfts[at]?.percentile(50) ?? null);
  const ok = requests.reduce((sum, value) => sum + value, 0), failed = failures.reduce((sum, value) => sum + value, 0);
  return { start: new Date(start).toISOString(), bucketMs: size, requests, failed: failures, ttftMs, successPct: ok + failed ? round1(ok / (ok + failed) * 100) : null };
}

/** The three strips, or null for a model with no requests and no failures in the last 7 days (most listed models): the page shows "Not used" there. */
const uptimeOf = (slot: Slot, now: number): HealthRow['uptime'] => slot.weekOk.length || slot.weekFailures.length
  ? { live: strip(slot, now, STRIPS.live.span, STRIPS.live.count), day: strip(slot, now, STRIPS.day.span, STRIPS.day.count), week: strip(slot, now, STRIPS.week.span, STRIPS.week.count) }
  : null;

export function healthReport(input: HealthInput): HealthReport {
  const { span } = HEALTH_WINDOWS[input.window];
  const start = input.now - span;
  const weekStart = input.now - WEEK;
  const accounts = new Map(input.accounts.map(account => [account.id, account]));
  const slots = new Map<string, Slot>();
  const unattributed = { requests: 0, failed: 0 };
  const slotFor = (upstreamId: string, upstreamName: string, group: string | null, model: string) => {
    const key = input.key(model);
    const id = `${upstreamId}\u0000${group ?? ''}\u0000${key.id}`;
    let slot = slots.get(id);
    if (!slot) slots.set(id, slot = { upstreamId, upstreamName, group, keyId: key.id, catalogModelId: key.catalogModelId, names: new Map(), ok: [], failures: [], client: 0, retried: 0, accounts: new Set(), weekOk: [], weekFailures: [] });
    return slot;
  };
  const viaAccount = (accountId: string, model: string, weight = 1) => {
    const account = accounts.get(accountId);
    if (!account?.match.upstreamId) return null;
    const slot = slotFor(account.match.upstreamId, account.match.upstreamName ?? account.match.upstreamId, account.match.group, model);
    slot.accounts.add(account.name);
    slot.names.set(model, (slot.names.get(model) ?? 0) + weight);
    return slot;
  };
  for (const usage of input.usage) {
    const time = Date.parse(usage.at);
    if (time < weekStart) continue;
    const slot = viaAccount(usage.accountId, usage.model, requestsOf(usage));
    if (slot) { slot.weekOk.push(usage); if (time >= start) slot.ok.push(usage); }
    else if (time >= start) unattributed.requests += requestsOf(usage);
  }
  for (const error of input.errors) {
    const time = Date.parse(error.at);
    if (time < weekStart) continue;
    const message = errorText(error.message);
    const kind = errorKind(error.status, error.type, message);
    const slot = viaAccount(error.accountId, error.model);
    if (!slot) { if (kind !== 'client' && time >= start) unattributed.failed++; continue; }
    if (kind === 'client') { if (time >= start) slot.client++; continue; }
    const failure = { ...error, message, kind };
    slot.weekFailures.push(failure);
    if (time >= start) slot.failures.push(failure);
  }
  for (const error of input.retried ?? []) {
    if (Date.parse(error.at) < start) continue;
    const slot = viaAccount(error.accountId, error.model);
    if (slot) slot.retried++;
  }
  for (const listed of input.listed) slotFor(listed.upstreamId, listed.upstreamName, listed.group, listed.model).listedName ??= listed.model;

  const rows: HealthRow[] = [...slots.values()].map(slot => {
    const ttfts = new Samples(), durations = new Samples(), speeds = new Samples();
    for (const usage of slot.ok) {
      addTtft(ttfts, usage, true);
      if (isTotal(usage)) { durations.addHistogram(usage.duration); speeds.addHistogram(usage.tps); continue; }
      if (usage.durationMs !== undefined) durations.add(usage.durationMs);
      const speed = speedOf(usage);
      if (speed !== null) speeds.add(speed);
    }
    const requests = requestCount(slot.ok);
    const prompt = slot.ok.reduce((sum, usage) => sum + usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens, 0);
    const cacheRead = slot.ok.reduce((sum, usage) => sum + usage.cacheReadTokens, 0);
    const cacheWrite = slot.ok.reduce((sum, usage) => sum + usage.cacheWriteTokens, 0);
    const errors = { rate_limit: 0, server: 0, timeout: 0, auth: 0, other: 0 };
    for (const failure of slot.failures) errors[failure.kind]++;
    const attempts = requests + slot.failures.length;
    const lastOk = slot.ok.reduce<string | null>((latest, usage) => !latest || lastOf(usage) > latest ? lastOf(usage) : latest, null);
    const lastFailure = slot.failures.reduce<Failure | null>((latest, failure) => !latest || failure.at > latest.at ? failure : latest, null);
    const mostUsed = [...slot.names.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
    return {
      upstreamId: slot.upstreamId, upstreamName: slot.upstreamName, group: slot.group, model: slot.listedName ?? mostUsed ?? slot.keyId, catalogModelId: slot.catalogModelId,
      status: 'idle', reasons: [],
      requests, failed: slot.failures.length, errors, clientErrors: slot.client, retried: slot.retried,
      successPct: attempts ? round1(requests / attempts * 100) : null,
      ttft: ttfts.size ? { p50: ttfts.percentile(50)!, p95: ttfts.percentile(95)!, samples: ttfts.size } : null,
      durationP50: durations.percentile(50),
      outputTps: speeds.size ? round1(speeds.percentile(50)!) : null,
      cache: prompt > 0 && cacheRead + cacheWrite > 0 ? { hitPct: round1(cacheRead / prompt * 100), writePct: round1(cacheWrite / prompt * 100), promptTokens: prompt } : null,
      lastOkAt: lastOk,
      lastError: lastFailure ? { at: lastFailure.at, status: lastFailure.status, kind: lastFailure.kind, message: lastFailure.message } : null,
      issues: issueCounts(slot.failures),
      accounts: [...slot.accounts].sort(),
      uptime: uptimeOf(slot, input.now),
      // Kept for judging below; removed before returning.
      ...{ _slot: slot },
    } as HealthRow & { _slot: Slot };
  });

  // Rows of the same model (its catalog id, else its name), to compare each with the others: looked up once, not searched for each row.
  const sameModel = new Map<string, Array<HealthRow & { _slot: Slot }>>();
  for (const row of rows as Array<HealthRow & { _slot: Slot }>) {
    const key = `${row.catalogModelId ?? ''}\u0000${row._slot.keyId}`;
    const list = sameModel.get(key);
    if (list) list.push(row); else sameModel.set(key, [row]);
  }
  for (const row of rows as Array<HealthRow & { _slot: Slot }>) {
    const slot = row._slot;
    const attempts = row.requests + row.failed;
    if (!attempts) continue;
    const reasons: HealthReason[] = [];
    let down = false;
    // Newest first: how many failures in a row, and since when.
    // A total stands for its newest request: only the newest success counts here.
    const events = [...slot.ok.map(usage => ({ at: lastOf(usage), ok: true })), ...slot.failures.map(failure => ({ at: failure.at, ok: false }))].sort((left, right) => right.at.localeCompare(left.at));
    const streak = events.findIndex(event => event.ok);
    const failingRun = streak === -1 ? events.length : streak;
    if (failingRun >= RULES.failStreak && (!row.lastOkAt || input.now - Date.parse(row.lastOkAt) > RULES.quietMs)) {
      reasons.push({ kind: 'failing', since: events[failingRun - 1]!.at });
      down = true;
    }
    const kinds = Object.entries(row.errors) as Array<[Exclude<ErrorKind, 'client'>, number]>;
    const topKind = row.failed ? kinds.sort((left, right) => right[1] - left[1])[0]![0] : null;
    if (!down && row.successPct !== null && row.successPct < RULES.downBelowPct) { reasons.push({ kind: 'low_success', successPct: row.successPct, topKind }); down = true; }
    const rateLimitedPct = round1(row.errors.rate_limit / attempts * 100);
    if (!down && row.successPct !== null && row.successPct < RULES.degradedBelowPct && !(topKind === 'rate_limit' && rateLimitedPct >= RULES.rateLimitedFromPct)) {
      reasons.push({ kind: 'errors', failPct: round1(100 - row.successPct), topKind });
    }
    if (rateLimitedPct >= RULES.rateLimitedFromPct) reasons.push({ kind: 'rate_limited', pct: rateLimitedPct, peak: busiestHours(slot.failures.filter(failure => failure.kind === 'rate_limit').map(failure => failure.at)) });

    const peers = sameModel.get(`${row.catalogModelId ?? ''}\u0000${slot.keyId}`)!.filter(other => other !== row && other.catalogModelId === row.catalogModelId);
    const fastest = [row, ...peers].filter(item => item.ttft && item.ttft.samples >= RULES.minTtftSamples).sort((left, right) => left.ttft!.p50 - right.ttft!.p50)[0];
    if (row.ttft && row.ttft.samples >= RULES.minTtftSamples && fastest && fastest !== row && row.ttft.p50 >= fastest.ttft!.p50 * RULES.slowRatio && row.ttft.p50 - fastest.ttft!.p50 >= RULES.slowMinMs) {
      reasons.push({ kind: 'slow_ttft', ratio: round1(row.ttft.p50 / fastest.ttft!.p50), ttftMs: row.ttft.p50, best: { upstreamName: fastest.upstreamName, group: fastest.group, ttftMs: fastest.ttft!.p50 } });
    }
    const peerHits = sortNumbers(peers.filter(peer => peer.cache && peer.cache.promptTokens >= RULES.cacheMinPromptTokens).map(peer => peer.cache!.hitPct));
    const peerPct = percentile(peerHits, 50);
    if (row.cache && row.cache.promptTokens >= RULES.cacheMinPromptTokens && peerPct !== null && peerPct >= RULES.cachePeerMinPct && row.cache.hitPct <= peerPct - RULES.cacheGapPts) {
      const price = row.group ? input.price(row.upstreamId, row.group, slot.keyId) : null;
      const saving = price?.input !== undefined ? price.input - (price.cacheRead ?? price.input) : null;
      const lossUsd = saving !== null && saving > 0 ? Math.round((peerPct - row.cache.hitPct) / 100 * row.cache.promptTokens * saving / 1e6 * 100) / 100 : null;
      reasons.push({ kind: 'cache', hitPct: row.cache.hitPct, peerPct, lossUsd });
    }
    row.reasons = reasons;
    row.status = down ? 'down' : reasons.length ? 'degraded' : 'healthy';
  }

  const clean = (rows as Array<HealthRow & { _slot?: Slot }>).map(({ _slot, ...row }) => row as HealthRow)
    .sort((left, right) => severity[left.status] - severity[right.status] || right.requests + right.failed - (left.requests + left.failed) || left.upstreamName.localeCompare(right.upstreamName));
  const totalsOf = (list: HealthRow[], slotsList: Slot[]): HealthTotals => {
    const requests = list.reduce((sum, row) => sum + row.requests, 0), failed = list.reduce((sum, row) => sum + row.failed, 0);
    const ttfts = new Samples();
    for (const slot of slotsList) for (const usage of slot.ok) addTtft(ttfts, usage, false);
    const prompt = slotsList.reduce((sum, slot) => sum + slot.ok.reduce((inner, usage) => inner + usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens, 0), 0);
    const hits = slotsList.reduce((sum, slot) => sum + slot.ok.reduce((inner, usage) => inner + usage.cacheReadTokens, 0), 0);
    const statuses: Record<HealthStatus, number> = { healthy: 0, degraded: 0, down: 0, idle: 0 };
    for (const row of list) statuses[row.status]++;
    const retried = list.reduce((sum, row) => sum + (row.retried ?? 0), 0);
    return { requests, failed, retried, successPct: requests + failed ? round1(requests / (requests + failed) * 100) : null, ttftP50: ttfts.percentile(50), cacheHitPct: prompt ? round1(hits / prompt * 100) : null, statuses };
  };
  const allSlots = [...slots.values()];
  // Each provider's rows (in the order they are shown) and slots, gathered once.
  const byProvider = new Map<string, { rows: HealthRow[]; slots: Slot[] }>();
  for (const row of clean) {
    const entry = byProvider.get(row.upstreamId);
    if (entry) entry.rows.push(row); else byProvider.set(row.upstreamId, { rows: [row], slots: [] });
  }
  for (const slot of allSlots) byProvider.get(slot.upstreamId)?.slots.push(slot);
  return {
    window: input.window, generatedAt: new Date(input.now).toISOString(),
    rows: clean,
    totals: totalsOf(clean, allSlots),
    providers: [...byProvider].map(([upstreamId, { rows: list, slots: providerSlots }]) => {
      const totals = totalsOf(list, providerSlots);
      const status: HealthStatus = totals.statuses.down ? 'down' : totals.statuses.degraded ? 'degraded' : totals.statuses.healthy ? 'healthy' : 'idle';
      return { upstreamId, upstreamName: list[0]!.upstreamName, status, ...totals };
    }),
    unattributed,
  };
}

/** The 3 hours of the day (UTC) with most of these events, when they hold at least 60% of them. */
function busiestHours(times: string[]): { fromHourUtc: number; toHourUtc: number; share: number } | null {
  if (times.length < 10) return null;
  const hours = Array.from({ length: 24 }, () => 0);
  for (const at of times) hours[new Date(at).getUTCHours()]!++;
  let best = 0, from = 0;
  for (let hour = 0; hour < 24; hour++) {
    const sum = hours[hour]! + hours[(hour + 1) % 24]! + hours[(hour + 2) % 24]!;
    // On a tie, start the window at an hour that has events, not empty hours before them.
    if (sum > best || (sum === best && hours[from] === 0 && hours[hour]! > 0)) { best = sum; from = hour; }
  }
  const share = best / times.length;
  return share >= 0.6 ? { fromHourUtc: from, toHourUtc: (from + 3) % 24, share: round1(share * 100) } : null;
}

/** What caused a row's failures, most frequent first (see errors.ts). */
function issueCounts(failures: OwnError[]): Array<{ kind: ErrorIssueKind; count: number }> {
  const counts = new Map<ErrorIssueKind, number>();
  for (const failure of failures) { const kind = classifyError(failure.status, failure.type, failure.message, 'own'); counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  return [...counts].map(([kind, count]) => ({ kind, count })).sort((left, right) => right.count - left.count);
}
