import type { LogKey, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import type { NormalizedGroup, PlatformAdapter } from './adapter.js';
import { QUOTA_PER_UNIT, finite, list, record, text } from './units.js';

/**
 * One API (songquanpeng/one-api), checked against main and v0.6.10. Replies are
 * `{ success, message, data }`. Auth is the account's access token in
 * `Authorization` (raw or `Bearer`). There is no 2FA and no Turnstile on login.
 *
 * One API shows a user neither the groups nor any ratios. It does write the
 * factors it charged into each log's `content`, rounded to two decimals:
 * "倍率：1.50 × 0.75 × 4.00" (main) or "模型倍率 1.50，分组倍率 0.75，补全倍率 4.00" (v0.6.x).
 */
export const oneApiAdapter: PlatformAdapter = {
  platform: 'oneapi',
  endpoints: [
    { key: 'self', path: '/api/user/self', note: 'Your group and remaining quota' },
    { key: 'models', path: '/api/user/available_models', note: 'Models your group can use' },
    { key: 'logs', path: '/api/log/self?type=2&p=0', note: 'Consumption logs, 10 a page, with the factors charged' },
  ],
  normalize(payloads, upstreamId) {
    const self = record(data(payloads.self));
    const group = text(self.group, 'default');
    const logs = oneApiLogs(payloads.logs, upstreamId, group);
    const latestRatio = logs.find(log => log.ratios?.group !== undefined)?.ratios?.group;
    const groups: NormalizedGroup[] = [{
      name: group,
      description: latestRatio === undefined ? 'Your account group. Its multiplier shows once a log carries it.' : 'Your account group; multiplier read from your usage logs',
      multiplier: latestRatio ?? null, source: 'usage_logs',
    }];
    const models = list(data(payloads.models)).map(value => text(value)).filter(Boolean);
    const quota = finite(self.quota);
    return {
      groups, listed: [], logs,
      unpricedModels: models.map(model => ({ group, model })),
      balanceRaw: quota === undefined ? null : quota / QUOTA_PER_UNIT,
      accountGroup: group,
      chargeStep: 1 / QUOTA_PER_UNIT,
    };
  },
};

function data(raw: unknown): unknown {
  const envelope = record(raw);
  if (envelope.success === false) throw new Error(text(envelope.message, 'The panel refused the request.'));
  return envelope.data;
}

/** `token_id` (above 0) and `token_name`, as the log's key, when the row has either. */
function keyOfItem(item: Record<string, unknown>): { key?: LogKey } {
  const number = finite(item.token_id);
  const id = number !== undefined && number > 0 ? String(number) : '';
  const name = text(item.token_name);
  return id || name ? { key: { ...(id ? { id } : {}), ...(name ? { name } : {}) } } : {};
}

const CURRENT = /倍率[：:]\s*([\d.]+)\s*[×x*]\s*([\d.]+)\s*[×x*]\s*([\d.]+)/;
const LEGACY = /模型倍率\s*([\d.]+)\s*[，,]\s*分组倍率\s*([\d.]+)(?:\s*[，,]\s*补全倍率\s*([\d.]+))?/;

/** Model × group × completion factors from a log's text, in either format. */
export function parseOneApiContent(content: string): UsageLog['ratios'] | undefined {
  const match = CURRENT.exec(content) ?? LEGACY.exec(content);
  if (!match) return undefined;
  return { model: Number(match[1]) * (1_000_000 / QUOTA_PER_UNIT / 2), group: Number(match[2]), completion: match[3] === undefined ? 1 : Number(match[3]) };
}

/**
 * One API logs carry no group (every request is billed at the account's group)
 * and no ID, so one is made from the time and position. They do name the key
 * (`token_name`, and `token_id` where the panel gives it).
 */
export function oneApiLogs(raw: unknown, upstreamId: string, group: string): UsageLog[] {
  const payload = data(raw);
  const items = Array.isArray(payload) ? payload : list(record(payload).items);
  return items.map(record).filter(item => Number(item.type ?? 2) === 2).map((item, index) => {
    const ratios = parseOneApiContent(text(item.content));
    const created = finite(item.created_at) ?? 0;
    return {
      id: `${upstreamId}:${text(item.id) || `${created}-${index}`}`, upstreamId,
      at: new Date(created * 1000).toISOString(),
      group, model: text(item.model_name, 'unknown'),
      inputTokens: finite(item.prompt_tokens) ?? 0, outputTokens: finite(item.completion_tokens) ?? 0,
      cacheReadTokens: 0, cacheWriteTokens: 0,
      chargedQuotaUsd: (finite(item.quota) ?? 0) / QUOTA_PER_UNIT,
      ...(ratios ? { ratios, ratiosRounded: true } : {}),
      ...keyOfItem(item),
    } satisfies UsageLog;
  });
}
