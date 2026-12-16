import { describe, expect, it } from 'vitest';
import { healthBuckets, type GroupModelPrice, type OwnAccount } from '@kineticrouter/portal-contract/upstreams';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { errorKind, healthReport, classifyError, errorReport, messageSignature, newApiErrors, sub2apiErrors, ownFailures, type OwnError, type OwnUsage, runways } from '@kineticrouter/upstream-client';
import { changesWorld } from './fixtures/upstreams-changes';

/** A fresh demo: the sample providers and your sample Sub2API, with no delays. */
async function demo(now: number) {
  const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
  await service.seed(now);
  const own = new OwnService(service, () => 0);
  await own.refresh(now, true);
  const at = new Date(now);
  const group = async (name: string) => (await own.margins(at)).groups.find(item => item.group.name === name)!;
  const row = async (name: string, model: string) => (await group(name)).rows.find(item => item.model === model)!;
  return { service, own, group, row, account: async (name: string) => (await own.platform()).accounts.find(item => item.name === name) };
}

describe('provider health', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const minutes = (value: number) => new Date(now - value * 60_000).toISOString();
  const account = (id: string, upstreamId: string, group: string | null): OwnAccount => ({
    id, name: `acct-${id}`, platform: 'anthropic', type: 'apikey', baseUrl: `https://${upstreamId}.example`, groupIds: ['1'], status: 'active', costMultiplier: null, requests: 0,
    match: { upstreamId, upstreamName: upstreamId.toUpperCase(), group, groupSource: group ? 'manual' : null, reason: '', via: 'address', route: null },
  });
  const ok = (accountId: string, at: string, extra: Partial<OwnUsage> = {}): OwnUsage => ({ id: `${accountId}-${at}`, at, groupId: '1', accountId, model: 'claude-x', inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0, stream: true, firstTokenMs: 800, durationMs: 4_800, ...extra });
  const fail = (accountId: string, at: string, status: number, message = 'failed'): OwnError => ({ id: `${accountId}-e-${at}`, at, groupId: '1', accountId, model: 'claude-x', status, type: '', message });
  const run = (usage: OwnUsage[], errors: OwnError[], accounts: OwnAccount[], listed: Array<{ upstreamId: string; upstreamName: string; group: string; model: string }> = []) => healthReport({
    usage, errors, accounts, window: '24h', now, listed,
    key: model => ({ id: model, catalogModelId: model }),
    price: () => ({ input: 3, output: 15, cacheRead: 0.3 }),
  });
  const rowOf = (report: ReturnType<typeof run>, upstreamId: string) => report.rows.find(row => row.upstreamId === upstreamId)!;

  it('filters older error messages before showing the most recent failure in Health', () => {
    const error = fail('a', minutes(3), 500, 'Authorization: Bearer example-only');
    const report = run([], [error], [account('a', 'p', 'g')]);
    expect(rowOf(report, 'p').lastError?.message).toBe('Credential details removed.');
    expect(JSON.stringify(report)).not.toContain('example-only');
  });

  it('sorts failures into kinds, and never blames a provider for a customer’s bad request', () => {
    expect(errorKind(429)).toBe('rate_limit');
    expect(errorKind(504)).toBe('timeout');
    expect(errorKind(502, 'upstream_error', 'request timed out')).toBe('timeout');
    expect(errorKind(529)).toBe('server');
    expect(errorKind(401)).toBe('auth');
    expect(errorKind(400, 'invalid_request', 'prompt is too long')).toBe('client');
  });

  it('measures success, TTFT, speed and cache, and leaves customer mistakes out', () => {
    const usage = Array.from({ length: 40 }, (_, index) => ok('a', minutes(index * 20 + 5), { firstTokenMs: 500 + index * 10, cacheReadTokens: 3_000, cacheWriteTokens: 0 }));
    const report = run(usage, [fail('a', minutes(100), 502), fail('a', minutes(110), 400, 'prompt is too long')], [account('a', 'p', 'g')]);
    const row = rowOf(report, 'p');
    expect(row).toMatchObject({ requests: 40, failed: 1, clientErrors: 1, successPct: 97.6, errors: { server: 1 } });
    expect(row.ttft).toMatchObject({ p50: 690, p95: 870, samples: 40 });
    // 200 tokens over (4.8 s − first token); the median request’s first token is 690 ms.
    expect(row.outputTps).toBe(48.7);
    expect(row.cache).toMatchObject({ hitPct: 75, writePct: 0 });
    expect(row.status).toBe('degraded');
    expect(row.reasons).toEqual([{ kind: 'errors', failPct: 2.4, topKind: 'server' }]);
    expect([row.uptime!.live.requests.length, row.uptime!.day.requests.length, row.uptime!.week.requests.length]).toEqual([12, 12, 7]);
    expect(row.uptime!.week.successPct).toBe(row.successPct);
  });

  it('marks a group down when every recent request fails', () => {
    const usage = Array.from({ length: 30 }, (_, index) => ok('a', minutes(200 + index * 10)));
    const errors = Array.from({ length: 12 }, (_, index) => fail('a', minutes(5 + index * 12), 503, 'No available accounts'));
    const row = rowOf(run(usage, errors, [account('a', 'p', 'g')]), 'p');
    expect(row.status).toBe('down');
    expect(row.reasons[0]).toEqual({ kind: 'failing', since: minutes(5 + 11 * 12) });
  });

  it('finds rate limits at the same hours, slow first tokens and broken caching against other providers of the same model', () => {
    const usage = [
      ...Array.from({ length: 60 }, (_, index) => ok('fast', minutes(index * 20 + 3), { firstTokenMs: 600, cacheReadTokens: 50_000, inputTokens: 5_000 })),
      ...Array.from({ length: 60 }, (_, index) => ok('slow', minutes(index * 20 + 4), { firstTokenMs: 2_000, cacheReadTokens: 2_000, cacheWriteTokens: 48_000, inputTokens: 5_000 })),
    ];
    const peak = Array.from({ length: 12 }, (_, index) => fail('slow', new Date(Date.UTC(2026, 10, 30, 12, index * 5)).toISOString(), 429, 'rate limit'));
    const report = run(usage, peak, [account('fast', 'p', 'g'), account('slow', 'q', 'h')]);
    const slow = rowOf(report, 'q');
    expect(slow.status).toBe('degraded');
    expect(slow.reasons.map(reason => reason.kind).sort()).toEqual(['cache', 'rate_limited', 'slow_ttft']);
    expect(slow.reasons.find(reason => reason.kind === 'rate_limited')).toMatchObject({ pct: 16.7, peak: { fromHourUtc: 12, toHourUtc: 15, share: 100 } });
    expect(slow.reasons.find(reason => reason.kind === 'slow_ttft')).toMatchObject({ ratio: 3.3, best: { upstreamName: 'P', ttftMs: 600 } });
    // 87.3 points more of 3.3M prompt tokens at $3 − $0.30 per 1M.
    expect(slow.reasons.find(reason => reason.kind === 'cache')).toMatchObject({ hitPct: 3.6, peerPct: 90.9, lossUsd: 7.78 });
    expect(rowOf(report, 'p').status).toBe('healthy');
    expect(report.providers.find(item => item.upstreamId === 'q')!.status).toBe('degraded');
  });

  it('lists models with no traffic, and counts traffic it cannot place', () => {
    const report = run([ok('lost', minutes(10))], [], [{ ...account('lost', 'x', null), match: { ...account('lost', 'x', null).match, upstreamId: null, upstreamName: null } }],
      [{ upstreamId: 'p', upstreamName: 'P', group: 'g', model: 'claude-x' }]);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ status: 'idle', requests: 0, successPct: null });
    expect(report.unattributed).toEqual({ requests: 1, failed: 0 });
  });

  it('sends no uptime strips for a model unused all week, and compact strips for one used earlier in the week', () => {
    const days = (value: number) => minutes(value * 24 * 60);
    const report = run([ok('a', days(3.5), { firstTokenMs: 900 }), ok('a', days(3.6), { firstTokenMs: 900 })], [fail('a', days(2.5), 502)], [account('a', 'p', 'g')],
      [{ upstreamId: 'p', upstreamName: 'P', group: 'g', model: 'claude-x' }, { upstreamId: 'p', upstreamName: 'P', group: 'g', model: 'claude-y' }]);
    const unused = report.rows.find(row => row.model === 'claude-y')!;
    expect(unused).toMatchObject({ status: 'idle', uptime: null });
    // No traffic in the 24 hours, so idle too, but its week shows.
    const earlier = report.rows.find(row => row.model === 'claude-x')!;
    expect(earlier.status).toBe('idle');
    const week = earlier.uptime!.week;
    expect(week).toMatchObject({ start: new Date(now - 7 * 86_400_000).toISOString(), bucketMs: 86_400_000, successPct: 66.7 });
    expect(week.requests).toEqual([0, 0, 0, 2, 0, 0, 0]);
    expect(week.failed).toEqual([0, 0, 0, 0, 1, 0, 0]);
    expect(week.ttftMs).toEqual([null, null, null, 900, null, null, null]);
    expect(healthBuckets(week)[3]).toEqual({ at: new Date(now - 4 * 86_400_000).toISOString(), requests: 2, failed: 0, ttftMs: 900 });
    // Each bucket is plain numbers: no time per bucket is sent.
    expect(JSON.stringify(earlier.uptime)).not.toMatch(/"at"/);
  });

  it('tells the demo’s stories', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    const own = new OwnService(service, () => 0);
    await own.refresh(now, true);
    const report = await own.health('24h', now);
    const find = (upstreamId: string, group: string, model: string) => report.rows.find(row => row.upstreamId === upstreamId && row.group === group && row.model === model)!;
    expect(find('pine-proxy', 'gemini-pro', 'gemini-3.1-pro-high').status).toBe('down');
    expect(find('harbor-relay', 'codex', 'gpt-6-luna').reasons.map(reason => reason.kind)).toContain('rate_limited');
    expect(find('harbor-relay', 'claude-pro', 'claude-sonnet-5-5').reasons.map(reason => reason.kind)).toContain('cache');
    expect(find('orbit-gate', 'vip', 'deepseek-v4-pro').reasons.map(reason => reason.kind)).toContain('slow_ttft');
    expect(find('lumen-api', 'svip', 'claude-sonnet-5-5').status).toBe('healthy');
    expect(report.providers.find(item => item.upstreamId === 'cobalt-hub')!.status).toBe('healthy');
  });
});

describe('provider errors', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const minutes = (value: number) => new Date(now - value * 60_000).toISOString();

  it('says who caused each failure', () => {
    expect(classifyError(403, 'billing_error', 'Insufficient account balance', 'own')).toBe('balance');
    expect(classifyError(403, '', '用户额度不足', 'panel')).toBe('balance');
    expect(classifyError(503, 'new_api_error', 'No available channel for model claude-opus-5-5 under group svip', 'panel')).toBe('no_channel');
    expect(classifyError(503, '', '当前分组 svip 下对于模型 x 无可用渠道', 'panel')).toBe('no_channel');
    expect(classifyError(401, '', 'Invalid API key', 'own')).toBe('key');
    expect(classifyError(429, '', 'Rate limit exceeded', 'own')).toBe('rate_limit');
    expect(classifyError(529, 'upstream_error', 'Overloaded', 'own')).toBe('vendor_overloaded');
    expect(classifyError(504, '', 'timed out after 300s', 'own')).toBe('timeout');
    expect(classifyError(522, '', 'Cloudflare: connection timed out', 'own')).toBe('timeout');
    expect(classifyError(521, '', 'Web server is down', 'own')).toBe('network');
    // A 5xx your Sub2API saw is the provider's; the same in the provider's own log came from its vendor.
    expect(classifyError(500, 'upstream_error', 'Upstream returned 500 Internal Server Error', 'own')).toBe('provider_error');
    expect(classifyError(500, 'upstream_error', 'internal server error', 'panel')).toBe('vendor_error');
    expect(classifyError(500, '', 'OpenAI returned 500', 'own')).toBe('vendor_error');
    expect(classifyError(400, 'invalid_request', 'prompt is too long', 'own')).toBe('customer');
    expect(messageSignature('No channel (request id: 2025113018230145) after 3.5s')).toBe(messageSignature('No channel (request id: 2025113018230999) after 12s'));
  });

  it('omits credentials echoed by panels and ops before storing or grouping errors', () => {
    const redacted = 'Credential details removed.';
    const created_at = minutes(5);
    const panel = sub2apiErrors({ data: { items: [{
      id: 3, created_at, message: 'Unauthorized: Bearer example-only', error_body: '{"accessToken":"test-only"}',
    }] } }, 'harbor');
    expect(panel[0]).toMatchObject({ message: redacted, body: redacted });
    const other = newApiErrors({ data: { items: [{ created_at: now / 1000, type: 5, content: 'Invalid key sk-fakeQWERTY12345' }] } }, 'lumen');
    expect(other[0]?.message).toBe(redacted);
    const messages = ['https://panel.example/?api_key=example-only', 'Cookie: session=example-only', 'Password: example-only', 'Token expired', 'x'.repeat(50_000)];
    const ops = ownFailures({ requestErrors: { items: messages.map(message => ({ created_at, message })) } });
    expect(ops.requestErrors.map(item => item.message)).toEqual([redacted, redacted, redacted, 'Token expired', 'Long provider error omitted.']);

    const legacy = { ...panel[0]!, status: 401, message: 'X-Api-Key: legacy-value', body: '{"refresh_token":"legacy-secret"}' };
    const report = errorReport({
      window: '24h', now, accounts: [], own: [],
      panels: [{ upstreamId: 'harbor', upstreamName: 'Harbor', state: 'read', note: '', errors: [legacy] }],
    });
    expect(report.issues[0]).toMatchObject({ kind: 'key', message: redacted, recent: [{ message: redacted, body: redacted }] });
    expect(JSON.stringify(report)).not.toContain('legacy');
    expect(legacy.message).toContain('legacy-value');
  });

  it('reads the panels’ own error logs', () => {
    const newApi = newApiErrors({ success: true, data: { items: [{ id: 7, request_id: 'req-7', created_at: now / 1000, type: 5, content: 'No available channel', model_name: 'claude-x', group: 'svip', other: '{"status_code":503,"error_type":"new_api_error"}' }, { id: 8, type: 2, content: 'not an error' }] } }, 'lumen');
    expect(newApi).toEqual([{ id: expect.stringMatching(/^lumen:err:r:req-7:[0-9a-f]{14}$/), upstreamId: 'lumen', at: new Date(now).toISOString(), group: 'svip', model: 'claude-x', status: 503, type: 'new_api_error', message: 'No available channel' }]);
    const sub2api = sub2apiErrors({ code: 0, data: { items: [{ id: 3, created_at: minutes(5), key_name: 'k', model: 'claude-x', status_code: 529, category: 'upstream_error', message: 'Overloaded', error_body: '{"type":"overloaded_error"}' }] } }, 'harbor');
    expect(sub2api[0]).toMatchObject({ group: null, status: 529, type: 'upstream_error', body: '{"type":"overloaded_error"}' });
  });

  it('groups both sides into issues, puts what needs action first, and spots what a provider hid', () => {
    const account = (id: string, upstreamId: string, group: string): OwnAccount => ({
      id, name: `acct-${id}`, platform: 'openai', type: 'apikey', baseUrl: null, groupIds: [], status: 'active', costMultiplier: null, requests: 0,
      match: { upstreamId, upstreamName: upstreamId.toUpperCase(), group, groupSource: 'manual', reason: '', via: 'address', route: null },
    });
    const own = (accountId: string, at: string, status: number, message: string, type = ''): OwnError => ({ id: `${accountId}${at}${message}`, at, groupId: '1', accountId, model: 'm', status, type, message });
    const report = errorReport({
      window: '24h', now, accounts: [account('a', 'p', 'g'), account('b', 'q', 'h')],
      own: [
        ...[5, 3, 1].map(value => own('a', minutes(value), 403, 'Insufficient account balance')),
        own('b', minutes(300), 429, 'Rate limit exceeded (retry in 12s)'), own('b', minutes(200), 429, 'Rate limit exceeded (retry in 3s)'),
        own('b', minutes(100), 400, 'prompt is too long'), own('x', minutes(10), 500, 'lost'),
        own('a', minutes(3 * 24 * 60), 500, 'outside the window'),
      ],
      panels: [
        { upstreamId: 'q', upstreamName: 'Q', state: 'read', note: '', errors: [
          { id: 'q1', upstreamId: 'q', at: minutes(250), group: null, model: 'm', status: 429, type: '', message: 'Rate limit exceeded (retry in 8s)' },
          { id: 'q2', upstreamId: 'q', at: minutes(60), group: null, model: 'm', status: 529, type: 'upstream_error', message: 'Overloaded, retried' },
        ] },
        { upstreamId: 'p', upstreamName: 'P', state: 'unsupported', note: '', errors: [] },
      ],
    });
    expect(report.issues.map(issue => [issue.upstreamId, issue.kind, issue.own, issue.panel])).toEqual([
      ['p', 'balance', 3, 0], ['q', 'rate_limit', 2, 1], ['q', 'vendor_overloaded', 0, 1], ['q', 'customer', 1, 0],
    ]);
    expect(report.issues[0]).toMatchObject({ urgent: true, ongoing: true, cause: 'provider', title: 'Balance ran out' });
    expect(report.issues[1]).toMatchObject({ ongoing: false, groups: ['h'], statuses: [429] });
    expect(report.issues[0]!.hourly[23]).toBe(3);
    expect(report.totals).toMatchObject({ own: 6, panel: 2, urgent: 1, ongoing: 1, byCause: { provider: 5, vendor: 1, network: 0, customer: 1 } });
    expect(report.unattributed).toBe(1);
  });

  it('tells the demo’s error stories', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(now);
    const own = new OwnService(service, () => 0);
    await own.refresh(now, true);
    const report = await own.errors('24h', now);
    const find = (upstreamId: string, kind: string) => report.issues.find(issue => issue.upstreamId === upstreamId && issue.kind === kind);
    expect(find('pine-proxy', 'balance')).toMatchObject({ urgent: true, ongoing: true });
    expect(report.issues[0]!.upstreamId).toBe('pine-proxy');
    expect(find('lumen-api', 'no_channel')).toMatchObject({ urgent: true, ongoing: false, models: ['claude-opus-5-5'] });
    expect(find('lumen-api', 'no_channel')!.own).toBeGreaterThan(0);
    expect(find('lumen-api', 'no_channel')!.panel).toBeGreaterThan(0);
    expect(find('harbor-relay', 'vendor_overloaded')!.panel).toBeGreaterThan(0);
    expect(Object.fromEntries(report.logs.map(log => [log.upstreamId, log.state]))).toEqual({ 'harbor-relay': 'read', 'lumen-api': 'read', 'orbit-gate': 'unsupported', 'cobalt-hub': 'empty', 'pine-proxy': 'unreadable' });
    // Health names the cause too.
    const pine = (await own.health('24h', now)).rows.find(row => row.upstreamId === 'pine-proxy' && row.model === 'gemini-2.5-pro')!;
    expect(pine.issues[0]!.kind).toBe('balance');
  });
});

describe('how long a balance lasts', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const price = (group: string, model: string, input: number, output: number): GroupModelPrice => ({ upstreamId: 'p', group, model, vendor: 'unknown', catalogModelId: null, billing: 'token', listed: null, real: { input, output }, source: 'pricing_api', observedAt: '' });
  const account = (id: string, group: string | null): OwnAccount => ({ id, name: `a${id}`, platform: 'openai', type: 'apikey', baseUrl: 'https://p.example', groupIds: ['1'], status: 'active', costMultiplier: null, requests: 0, match: { upstreamId: 'p', upstreamName: 'P', group, groupSource: group ? 'manual' : null, reason: '', via: 'address', route: null } });
  const use = (accountId: string, hoursAgo: number, model = 'm'): OwnUsage => ({ id: `${accountId}-${hoursAgo}`, at: new Date(now - hoursAgo * 3_600_000).toISOString(), groupId: '1', accountId, model, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedCredits: 0 });
  const run = (usage: OwnUsage[], extra: Partial<Parameters<typeof runways>[0]['providers'][number]> = {}) => runways({
    providers: [{ upstreamId: 'p', upstreamName: 'P', balanceUsd: 100, balanceAt: new Date(now - 3_600_000).toISOString(), stale: false, prices: [price('g', 'm', 2, 8)], failingSince: null, ...extra }],
    usage, accounts: [account('1', 'g'), account('2', null)], mappings: {}, now,
  })[0]!;

  it('divides what is left by what your accounts spend a day', () => {
    // $2 a request: 7 requests over the week is $2 a day, so $100 lasts 50 days.
    const steady = run([1, 2, 3, 4, 5, 6].map(day => use('1', day * 24 + 2)).concat(use('1', 30)));
    expect(steady).toMatchObject({ perDay7dUsd: 2, perDay24hUsd: 0, perDayUsd: 2, basis: '7d', daysLeft: 50, status: 'ok' });
    // A busy day counts straight away: $20 in the last 24 hours.
    const busy = run(Array.from({ length: 10 }, (_, index) => use('1', index + 2)));
    expect(busy).toMatchObject({ perDay24hUsd: 20, basis: '24h', daysLeft: 5, status: 'low' });
    expect(run(Array.from({ length: 30 }, (_, index) => use('1', (index + 2) / 2)), { balanceUsd: 100 })).toMatchObject({ status: 'critical' });
  });

  it('takes off what was spent since the balance was read, and counts what it cannot price', () => {
    // Read 3 days ago at $100; $2 a day spent since.
    const stale = run([10, 34, 58].map(hours => use('1', hours)), { balanceAt: new Date(now - 3 * 86_400_000).toISOString(), stale: true });
    expect(stale).toMatchObject({ spentSinceUsd: 6, estimateUsd: 94, stale: true });
    // An account with no known provider group, and a model with no price there: counted, not costed.
    expect(run([use('2', 5), use('1', 6, 'other')])).toMatchObject({ unknownCostRequests: 2, perDayUsd: 0, daysLeft: null, status: 'idle' });
    expect(run([], { balanceUsd: null })).toMatchObject({ status: 'unknown', daysLeft: null });
  });

  it('says empty as soon as requests fail for lack of balance, whatever the panel showed', async () => {
    expect(run([use('1', 5)], { failingSince: new Date(now - 3_600_000).toISOString() })).toMatchObject({ status: 'empty', daysLeft: 0 });
    const { own } = await demo(now);
    const byId = new Map((await own.runway(now)).map(item => [item.upstreamId, item]));
    // Pine Proxy's sign-in fails, so its balance is an old reading; its requests say the balance is gone.
    expect(byId.get('pine-proxy')).toMatchObject({ status: 'empty', stale: true, failingSince: expect.any(String) });
    // Harbor Relay carries most of the traffic on a small balance.
    expect(byId.get('harbor-relay')!.status).toBe('low');
    expect(byId.get('harbor-relay')!.daysLeft).toBeGreaterThan(3);
    expect(byId.get('cobalt-hub')!.status).toBe('ok');
  });
});

describe('whether a provider is worth using', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  it('counts the models it would serve for less, and the profit that adds at your traffic', async () => {
    // Changes are made the way the dashboard makes them (the executor on the sample Sub2API and panels).
    const world = await changesWorld(now);
    const { own, group, row } = world;
    const verdicts = new Map((await own.verdicts(now)).map(item => [item.upstreamId, item]));
    const lumen = verdicts.get('lumen-api')!;
    expect(lumen.verdict).toBe('worth_it');
    expect(lumen.cheaperFor).toBeGreaterThan(2);
    // The gain on one model is its week of tokens at today's cost, less the same tokens at Lumen's price.
    const line = lumen.lines.find(item => item.groupName === 'claude-max' && item.model === 'claude-sonnet-5-5')!;
    const sonnet = await row('claude-max', 'claude-sonnet-5-5');
    const cost = (prices: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }) => (sonnet.traffic.inputTokens * prices.input! + sonnet.traffic.outputTokens * prices.output! + sonnet.traffic.cacheReadTokens * prices.cacheRead! + sonnet.traffic.cacheWriteTokens * prices.cacheWrite!) / 1e6;
    expect(line).toMatchObject({ kind: 'cheaper', providerGroup: 'svip', account: 'no', requests: sonnet.traffic.requests });
    expect(line.gainUsd).toBeCloseTo(cost(sonnet.cost!) - cost(sonnet.options.find(option => option.upstreamId === 'lumen-api' && option.group === 'svip')!.real!), 3);
    expect(lumen.gainUsd).toBeCloseTo(lumen.lines.filter(item => item.kind === 'cheaper').reduce((sum, item) => sum + item.gainUsd!, 0), 3);
    // Providers already serving at the best price have nothing more to give; a dearer one says so.
    expect(verdicts.get('harbor-relay')).toMatchObject({ verdict: 'in_use', cheaperFor: 0, gainUsd: 0 });
    expect(verdicts.get('cobalt-hub')!.lines.some(item => item.kind === 'dearer')).toBe(true);
    // What to weigh against the price.
    expect(verdicts.get('pine-proxy')!.cautions.join(' ')).toMatch(/sign-in is failing.*balance has run out/);

    // Once it serves those models, the gain is taken and the verdict follows.
    expect((await world.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId: (await group('claude-max')).group.id, models: ['claude-sonnet-5-5', 'claude-opus-5-5'], start: 'main' })).state).toBe('applied');
    const after = (await own.verdicts(now)).find(item => item.upstreamId === 'lumen-api')!;
    expect(after.lines.find(item => item.groupName === 'claude-max' && item.model === 'claude-sonnet-5-5')).toMatchObject({ kind: 'serving', gainUsd: 0 });
    expect(after.gainUsd).toBeLessThan(lumen.gainUsd - line.gainUsd! + 0.01);
  });
});
