import { NOT_SERVED_DAYS, type GroupModelPrice, type NotServed, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import type { NormalizedSync } from '@kineticrouter/upstream-client';
import type { TestRun } from './probe-live.js';

/**
 * "Not served there" (the owner's request of 5 Dec 2026): a test request the
 * panel refused because it does not serve the model in that group is
 * remembered per (provider, provider group, model), with when and the
 * panel's words, on the provider's own record (UpstreamRecord.notServed, kept
 * in its jsonb data). While it holds, the model is not offered for tests in
 * that group, the group is not offered as a source for it (Compare prices,
 * the chooser, set-up), and its price does not count as missing.
 *
 * It clears by itself: when a later sync reads a request served for that pair
 * after it (a log row), when the panel's price list changes for it (its
 * listed price, the group's multiplier, or whether the group lists the model),
 * when a later test request for it is answered, and after NOT_SERVED_DAYS.
 */

/** One "not served" answer as kept. `listed`: the panel's price list for the pair when it was given (listedKey). */
export type NotServedMark = { group: string; model: string; at: string; message: string; status: number; listed: string | null };

const DAY = 86_400_000;

/** HTTP statuses a "not served" answer comes with. */
export const NOT_SERVED_STATUSES: ReadonlySet<number> = new Set([400, 404, 503]);

/**
 * The panels' words for "this group does not serve this model", in one place:
 * Sub2API ('Model "x" is not supported by any configured account in this
 * group'), New API and One API ("No available channel for model x under
 * group y", `model_not_found`, "当前分组 y 下对于模型 x 无可用渠道"). Only
 * answers about the model: Sub2API's 503 "No available accounts" is left
 * out, as it also comes when every account is only rate limited, busy or
 * paused for a while (a passing capacity gap, never remembered).
 */
export const NOT_SERVED_PATTERNS: readonly RegExp[] = [
  /not supported by any (configured )?accounts?/i,
  /model_not_found/i,
  /no available channels?\b/i,
  /无可用渠道/,
  /没有可用的?渠道/,
];

/** The reply codes that say the same (New API and OpenAI style `error.code`). */
const NOT_SERVED_CODES: ReadonlySet<string> = new Set(['model_not_found']);

/** Whether a refused test request's status, words and reply code (`error.code`) mean the group does not serve the model. */
export function isNotServedReply(status: number | null, message: string | null | undefined, code?: string | null): boolean {
  if (status === null || !NOT_SERVED_STATUSES.has(status)) return false;
  if (code && NOT_SERVED_CODES.has(code.toLowerCase())) return true;
  return Boolean(message) && NOT_SERVED_PATTERNS.some(pattern => pattern.test(message!));
}

/** The panel's words, without the "HTTP 404:" the dashboard puts first, cut short. */
export function shortMessage(message: string): string {
  const said = message.replace(/^HTTP \d{3}:\s*/, '').replace(/\s+/g, ' ').trim();
  return said.length > 120 ? `${said.slice(0, 119)}…` : said;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "5 Dec" (UTC). */
export const dayText = (iso: string) => { const at = new Date(iso); return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}`; };

/** "Not served there: <the panel's words>, 5 Dec." */
export function notServedText(mark: NotServed): string {
  return `Not served there: ${mark.message.replace(/[.!]+$/, '')}, ${dayText(mark.at)}.`;
}

/** The marks still in force at `now` (younger than NOT_SERVED_DAYS). */
export function activeNotServed(marks: NotServedMark[] | undefined, now: number): NotServedMark[] {
  return (marks ?? []).filter(mark => now - Date.parse(mark.at) < NOT_SERVED_DAYS * DAY);
}

const sorted = (value: Record<string, unknown>) => Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);

/** What the panel's price list says about one pair: its listed price, the group's multiplier, and whether the group lists the model without a price. */
export function listedKey(sync: Pick<NormalizedSync, 'listed' | 'groups' | 'unpricedModels'> | undefined, group: string, model: string): string | null {
  if (!sync) return null;
  const listed = sync.listed.find(item => item.group === group && item.model === model);
  const multiplier = sync.groups.find(item => item.name === group)?.multiplier ?? null;
  const unpriced = sync.unpricedModels.some(item => item.group === group && item.model === model);
  return JSON.stringify([listed ? [listed.billing, sorted(listed.listed)] : null, multiplier, unpriced]);
}

/**
 * The marks after a test run: its refused requests that mean "not served"
 * are added (replacing an older mark of the same pair), and a pair one of its
 * requests was answered for is cleared. Expired marks are dropped.
 */
export function marksAfterRun(marks: NotServedMark[] | undefined, run: Pick<TestRun, 'keys'>, sync: Pick<NormalizedSync, 'listed' | 'groups' | 'unpricedModels'> | undefined, now: number): NotServedMark[] {
  const pair = (group: string, model: string) => `${group}\u0000${model}`;
  const sent = [...run.keys.values()].flatMap(key => key.sent);
  const answered = new Set(sent.filter(item => item.ok).map(item => pair(item.group, item.model)));
  const fresh = new Map<string, NotServedMark>();
  for (const item of sent) {
    const key = pair(item.group, item.model);
    if (!item.reached || answered.has(key) || !isNotServedReply(item.status, item.message, item.code)) continue;
    fresh.set(key, { group: item.group, model: item.model, at: new Date(item.at).toISOString(), message: shortMessage(item.message!), status: item.status!, listed: listedKey(sync, item.group, item.model) });
  }
  const kept = activeNotServed(marks, now).filter(mark => !fresh.has(pair(mark.group, mark.model)) && !answered.has(pair(mark.group, mark.model)));
  return [...kept, ...fresh.values()];
}

/**
 * The marks after a sync: a pair a request was served for after its mark
 * (a log row of this read, the provider's traffic or a test's), or whose
 * price list changed, is cleared; expired marks are dropped. `logs`: the
 * read's rows, labelled with the provider's groups.
 */
export function marksAfterSync(marks: NotServedMark[] | undefined, sync: Pick<NormalizedSync, 'listed' | 'groups' | 'unpricedModels'>, logs: Array<Pick<UsageLog, 'group' | 'model' | 'at'>>, now: number): NotServedMark[] {
  return activeNotServed(marks, now).filter(mark => {
    const since = Date.parse(mark.at);
    if (logs.some(log => log.group === mark.group && log.model === mark.model && Date.parse(log.at) > since)) return false;
    return mark.listed === null || listedKey(sync, mark.group, mark.model) === mark.listed;
  });
}

/** Prices with the marks in force put on them (GroupModelPrice.notServed). */
export function withNotServed(prices: GroupModelPrice[], marks: NotServedMark[]): GroupModelPrice[] {
  if (!marks.length) return prices;
  const found = new Map(marks.map(mark => [`${mark.group}\u0000${mark.model}`, mark]));
  return prices.map(price => {
    const mark = found.get(`${price.group}\u0000${price.model}`);
    return mark ? { ...price, notServed: { at: mark.at, message: mark.message } } : price;
  });
}
