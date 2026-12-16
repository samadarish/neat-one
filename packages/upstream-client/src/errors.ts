import type { ErrorCause, ErrorIssue, ErrorIssueKind, ErrorLogState, ErrorOccurrence, ErrorReport, HealthWindow, OwnAccount, ProviderErrorLog } from '@kineticrouter/portal-contract/upstreams';
import { errorText } from './error-text.js';
import type { OwnError } from './own.js';

/**
 * Every failure, from both sides, grouped into issues so you never need to
 * open a provider's panel:
 * - your Sub2API's failed requests (your customers saw these);
 * - failures your Sub2API got from a provider and retried on another account
 *   (`retried`): your customers did not see them, but the account that failed
 *   did, so they are counted for its provider, never as `own`;
 * - the provider's own error log (Sub2API's per-key error list, New API's
 *   error logs when the panel keeps them). It also holds errors the provider
 *   retried and hid from you, such as the model vendor being overloaded.
 */
export const ISSUES: Record<ErrorIssueKind, { cause: ErrorCause; title: string; action: string; urgent: boolean }> = {
  balance: { cause: 'provider', title: 'Balance ran out', action: 'Top up on this provider, or move its traffic elsewhere until you do.', urgent: true },
  no_channel: { cause: 'provider', title: 'No capacity for this model', action: 'The provider has no channel or account for this model in this group. Route it to another provider or group, or ask them.', urgent: true },
  key: { cause: 'provider', title: 'Key rejected', action: 'The provider refused your key: it may be expired, disabled or banned. Replace it on the account.', urgent: true },
  rate_limit: { cause: 'provider', title: 'Rate limited', action: 'Spread traffic over more accounts or providers at busy hours.', urgent: false },
  provider_error: { cause: 'provider', title: 'Provider server error', action: 'Usually short. If it keeps happening, move traffic and tell the provider.', urgent: false },
  vendor_overloaded: { cause: 'vendor', title: 'Model vendor overloaded', action: 'The vendor behind the provider is busy (529). Nothing to fix on your side; another provider may be on a less busy account.', urgent: false },
  vendor_error: { cause: 'vendor', title: 'Error from the model vendor', action: 'The vendor behind the provider failed and the provider passed it on.', urgent: false },
  timeout: { cause: 'network', title: 'Timed out', action: 'Requests took too long. Check the API addresses tab for a faster route.', urgent: false },
  network: { cause: 'network', title: 'Connection failed', action: 'The provider could not be reached (CDN error, connection reset, TLS). Try another API address.', urgent: false },
  customer: { cause: 'customer', title: 'Customer request error', action: 'Caused by the request itself, such as a prompt that is too long. Not the provider’s fault.', urgent: false },
};

const VENDORS = /anthropic|openai|gemini|google|moonshot|deepseek|zhipu|xai|vertex|bedrock|azure/;

/**
 * What caused a failure, from its status, type and message. `panel` errors
 * come from the provider's own log, where a 5xx is what its vendor sent back.
 */
export function classifyError(status: number, type: string, message: string, source: 'own' | 'panel', body = ''): ErrorIssueKind {
  const text = `${type} ${message} ${body}`.toLowerCase();
  if (status === 402 || /insufficient[_ ](account )?(balance|quota)|quota (is )?not enough|余额不足|额度不足|额度已用尽|pre[- ]?consume|payment required/.test(text)) return 'balance';
  if (/no available (channel|account)|无可用渠道|没有可用|model .*(not (found|available|supported)|does not exist)|not available (in|for) (this )?group/.test(text)) return 'no_channel';
  if (status === 401 || /invalid (api[ _])?key|invalid token|token (is )?(expired|disabled|invalid)|令牌|key (is )?(disabled|revoked|banned)|unauthori[sz]ed/.test(text)) return 'key';
  if (status === 403) return /banned|suspended|disabled|forbidden/.test(text) ? 'key' : 'provider_error';
  if (status === 429 || /rate.?limit/.test(text)) return 'rate_limit';
  if (status === 529 || /overloaded/.test(text)) return 'vendor_overloaded';
  if (status === 408 || status === 504 || /timed? ?out|timeout|deadline exceeded/.test(text)) return 'timeout';
  if ((status >= 520 && status <= 526) || /cloudflare|connection (reset|refused|closed)|tls handshake|unexpected eof|no such host|econn/.test(text)) return 'network';
  if (status >= 500) return source === 'panel' || VENDORS.test(text) ? 'vendor_error' : 'provider_error';
  if (status >= 400) return 'customer';
  return 'provider_error';
}

/** The message with numbers, ids and quoted values blanked, so the same error groups together. */
export function messageSignature(message: string): string {
  return message.toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, '*')
    .replace(/\b[0-9a-f]{16,}\b/g, '*')
    .replace(/\d+(\.\d+)?/g, '#')
    .replace(/\s+/g, ' ').trim().slice(0, 140);
}

export type ErrorInput = {
  window: HealthWindow;
  now: number;
  own: OwnError[];
  /** Failures your Sub2API retried on another account (OwnSnapshot `retried`). */
  retried?: OwnError[];
  accounts: OwnAccount[];
  /** Each provider's own error log, and whether it could be read. */
  panels: Array<{ upstreamId: string; upstreamName: string; errors: ProviderErrorLog[]; state: ErrorLogState['state']; note: string }>;
};

const ONGOING_MS = 15 * 60_000;
const RECENT = 15;

export function errorReport(input: ErrorInput): ErrorReport {
  const start = input.now - (input.window === '7d' ? 7 : 1) * 86_400_000;
  const dayStart = input.now - 86_400_000;
  const accounts = new Map(input.accounts.map(account => [account.id, account]));
  type Counted = ErrorIssue & { retried: number; _seen: Array<{ at: number; source: ErrorOccurrence['source'] }> };
  const issues = new Map<string, Counted>();
  let unattributed = 0;
  const add = (upstreamId: string, upstreamName: string, occurrence: ErrorOccurrence, type: string) => {
    // Older rows predate ingestion filtering. The issue ID also derives from this text.
    occurrence.message = errorText(occurrence.message);
    if (occurrence.body) occurrence.body = errorText(occurrence.body, 'body');
    const kind = classifyError(occurrence.status, type, occurrence.message, occurrence.source === 'panel' ? 'panel' : 'own', occurrence.body);
    const id = `${upstreamId}|${kind}|${messageSignature(occurrence.message)}`;
    let issue = issues.get(id);
    if (!issue) {
      const meta = ISSUES[kind];
      issues.set(id, issue = {
        id, upstreamId, upstreamName, kind, cause: meta.cause, title: meta.title, action: meta.action, urgent: meta.urgent,
        message: occurrence.message, statuses: [], groups: [], models: [], own: 0, panel: 0, retried: 0, firstAt: occurrence.at, lastAt: occurrence.at, ongoing: false,
        hourly: Array.from({ length: 24 }, () => 0), recent: [], _seen: [],
      });
    }
    issue[occurrence.source]++;
    if (!issue.statuses.includes(occurrence.status)) issue.statuses.push(occurrence.status);
    if (occurrence.group && !issue.groups.includes(occurrence.group)) issue.groups.push(occurrence.group);
    if (!issue.models.includes(occurrence.model)) issue.models.push(occurrence.model);
    if (occurrence.at < issue.firstAt) issue.firstAt = occurrence.at;
    if (occurrence.at > issue.lastAt) { issue.lastAt = occurrence.at; issue.message = occurrence.message; }
    issue.recent.push(occurrence);
    issue._seen.push({ at: Date.parse(occurrence.at), source: occurrence.source });
  };

  for (const error of input.own) {
    if (Date.parse(error.at) < start) continue;
    const account = accounts.get(error.accountId);
    if (!account?.match.upstreamId) { unattributed++; continue; }
    add(account.match.upstreamId, account.match.upstreamName ?? account.match.upstreamId,
      { at: error.at, source: 'own', group: account.match.group, model: error.model, status: error.status, message: error.message, account: account.name }, error.type);
  }
  for (const error of input.retried ?? []) {
    if (Date.parse(error.at) < start) continue;
    const account = accounts.get(error.accountId);
    // Nobody saw these: one that cannot be placed is left out, not counted as unattributed.
    if (!account?.match.upstreamId) continue;
    add(account.match.upstreamId, account.match.upstreamName ?? account.match.upstreamId,
      { at: error.at, source: 'retried', group: account.match.group, model: error.model, status: error.status, message: error.message, account: account.name }, error.type);
  }
  for (const panel of input.panels) for (const error of panel.errors) {
    if (Date.parse(error.at) < start) continue;
    add(panel.upstreamId, panel.upstreamName, { at: error.at, source: 'panel', group: error.group, model: error.model, status: error.status, message: error.message, ...(error.body ? { body: error.body } : {}) }, error.type);
  }

  const list = [...issues.values()].map(({ _seen, ...issue }) => {
    // The hourly trend counts the side that saw more, so one failure seen on both sides is not counted twice.
    const side: ErrorOccurrence['source'] = issue.own >= issue.panel ? (issue.retried > issue.own ? 'retried' : 'own') : issue.retried > issue.panel ? 'retried' : 'panel';
    for (const seen of _seen) if (seen.source === side && seen.at >= dayStart) issue.hourly[Math.min(23, Math.floor((seen.at - dayStart) / 3_600_000))]!++;
    issue.recent = issue.recent.sort((left, right) => right.at.localeCompare(left.at)).slice(0, RECENT);
    issue.ongoing = input.now - Date.parse(issue.lastAt) <= ONGOING_MS;
    issue.statuses.sort((left, right) => left - right);
    issue.models.sort();
    issue.groups.sort();
    return issue as ErrorIssue & { retried: number };
  });
  const weight = (issue: ErrorIssue) => (issue.ongoing && issue.urgent ? 0 : issue.urgent ? 1 : issue.ongoing ? 2 : issue.cause === 'customer' ? 4 : 3);
  list.sort((left, right) => weight(left) - weight(right) || Math.max(right.own, right.panel) - Math.max(left.own, left.panel) || right.lastAt.localeCompare(left.lastAt));

  const byCause: Record<ErrorCause, number> = { provider: 0, vendor: 0, network: 0, customer: 0 };
  for (const issue of list) byCause[issue.cause] += Math.max(issue.own, issue.panel);
  return {
    window: input.window, generatedAt: new Date(input.now).toISOString(), issues: list,
    totals: {
      own: list.reduce((sum, issue) => sum + issue.own, 0), panel: list.reduce((sum, issue) => sum + issue.panel, 0), retried: list.reduce((sum, issue) => sum + issue.retried, 0), byCause,
      urgent: list.filter(issue => issue.urgent).length, ongoing: list.filter(issue => issue.ongoing && issue.cause !== 'customer').length,
    },
    logs: input.panels.map(panel => ({ upstreamId: panel.upstreamId, upstreamName: panel.upstreamName, state: panel.state, note: panel.note, count: panel.errors.filter(error => Date.parse(error.at) >= start).length })),
    unattributed,
  };
}
