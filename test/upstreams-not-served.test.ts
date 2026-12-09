import { describe, expect, it } from 'vitest';
import type { DashboardSettings, GroupModelPrice, OwnAccount, Upstream } from '@kineticrouter/portal-contract/upstreams';
import { compareReport, marginReport, providerVerdicts, type NormalizedSync, type OwnSnapshot } from '@kineticrouter/upstream-client';
import {
  activeNotServed, isNotServedReply, listedKey, marksAfterRun, marksAfterSync, notServedText, shortMessage, withNotServed, type NotServedMark,
} from '../apps/bff/src/upstreams/not-served';
import type { SentTest, TestKey } from '../apps/bff/src/upstreams/probe-live';

/*
 * "Not served there" (the owner's request, 5 Dec 2026): which panel answers
 * mean a provider group does not serve a model, how a test run and a later
 * sync keep and clear them, and that a provider group marked so is never
 * offered as a source (Compare prices, the chooser, the verdict). Pure
 * functions, no network.
 */

const T0 = Date.UTC(2026, 11, 5, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const SUB2API_404 = 'HTTP 404: Model "claude-haiku-5-5" is not supported by any configured account in this group';

describe('which answers mean “not served there”', () => {
  it('knows Sub2API’s, New API’s and One API’s words, with a 400, 404 or 503', () => {
    expect(isNotServedReply(404, SUB2API_404)).toBe(true);
    expect(isNotServedReply(503, 'HTTP 503: No available channel for model glm-5.3-flash under group vip (request id: 2026120512)')).toBe(true);
    expect(isNotServedReply(503, 'HTTP 503: 当前分组 vip 下对于模型 glm-5.3-flash 无可用渠道')).toBe(true);
    expect(isNotServedReply(400, 'HTTP 400: model_not_found')).toBe(true);
    // The code alone, as New API and OpenAI-style replies carry it (`error.code`), with words that do not say it.
    expect(isNotServedReply(404, 'HTTP 404: The model `glm-9` does not exist', 'model_not_found')).toBe(true);
    expect(isNotServedReply(503, 'HTTP 503: busy', 'model_not_found')).toBe(true);
    expect(isNotServedReply(429, 'HTTP 429: busy', 'model_not_found')).toBe(false);
    // A test run keeps it from the code its reply carried (review).
    const coded = sent('aws', 'claude-haiku-5-5', { status: 404, ok: false, billed: 'no', message: 'HTTP 404: The model `claude-haiku-5-5` does not exist', code: 'model_not_found' });
    expect(marksAfterRun(undefined, runOf([coded]), sync(), T0)).toMatchObject([{ group: 'aws', model: 'claude-haiku-5-5', status: 404, message: 'The model `claude-haiku-5-5` does not exist' }]);
  });

  it('never takes Sub2API’s 503 “No available accounts” for it: every account may only be rate limited or busy for a while (review)', () => {
    expect(isNotServedReply(503, 'HTTP 503: No available accounts')).toBe(false);
    expect(isNotServedReply(503, 'HTTP 503: No available accounts: no available accounts supporting model: claude-haiku-5-5')).toBe(false);
    expect(isNotServedReply(503, 'HTTP 503: 无可用账号')).toBe(false);
    expect(marksAfterRun(undefined, runOf([sent('aws', 'claude-haiku-5-5', { status: 503, ok: false, billed: 'no', message: 'HTTP 503: No available accounts' })]), sync(), T0)).toEqual([]);
  });

  it('never takes a refused key, a rate limit, a server error or a plain 404 for it', () => {
    expect(isNotServedReply(401, 'HTTP 401: model_not_found')).toBe(false);
    expect(isNotServedReply(429, 'HTTP 429: No available accounts')).toBe(false);
    expect(isNotServedReply(500, 'HTTP 500: No available channel')).toBe(false);
    expect(isNotServedReply(404, 'HTTP 404: Not Found')).toBe(false);
    expect(isNotServedReply(null, SUB2API_404)).toBe(false);
  });

  it('keeps the panel’s words short, without the status, and says when', () => {
    expect(shortMessage(SUB2API_404)).toBe('Model "claude-haiku-5-5" is not supported by any configured account in this group');
    expect(shortMessage(`HTTP 503: ${'x'.repeat(300)}`)).toHaveLength(120);
    expect(notServedText({ at: iso(T0), message: 'No available accounts.' })).toBe('Not served there: No available accounts, 5 Dec.');
  });
});

/** A sent test request. */
const sent = (group: string, model: string, extra: Partial<SentTest>): SentTest => ({
  group, model, address: null, at: T0, reached: true, status: 200, ok: true, billed: 'yes', requestId: null, inputTokens: 10, outputTokens: 10, estimateUsd: 0.001, firstByteMs: 300, ...extra,
});
const runOf = (requests: SentTest[]) => ({ keys: new Map<number, TestKey>([[0, { position: 0, group: 'g', name: 'kr-pt-x-1', keyId: '1', quotaUsd: 0.5, firstEstimateUsd: 0.001, plannedUsd: 0.002, sent: requests, counterRaw: 0, rows: [] }]]) });
const refusal = (group: string, model: string) => sent(group, model, { status: 404, ok: false, billed: 'no', message: SUB2API_404 });
const sync = (multiplier = 1, input = 1): Pick<NormalizedSync, 'listed' | 'groups' | 'unpricedModels'> => ({
  listed: [{ group: 'aws', model: 'claude-haiku-5-5', billing: 'token', listed: { output: input * 5, input } }],
  groups: [{ name: 'aws', description: '', multiplier, source: 'api' }], unpricedModels: [],
});
const mark = (extra: Partial<NotServedMark> = {}): NotServedMark => ({ group: 'aws', model: 'claude-haiku-5-5', at: iso(T0), message: shortMessage(SUB2API_404), status: 404, listed: listedKey(sync(), 'aws', 'claude-haiku-5-5'), ...extra });

describe('keeping and clearing it', () => {
  it('a test run adds what was refused as not served, and clears a pair one of its requests was answered for', () => {
    expect(marksAfterRun(undefined, runOf([refusal('aws', 'claude-haiku-5-5')]), sync(), T0)).toEqual([mark()]);
    // Answered in the same run: it is served after all.
    expect(marksAfterRun(undefined, runOf([refusal('aws', 'claude-haiku-5-5'), sent('aws', 'claude-haiku-5-5', {})]), sync(), T0)).toEqual([]);
    // An earlier mark of a pair answered now goes; one of another pair stays.
    const other = mark({ group: 'kiro', listed: null });
    expect(marksAfterRun([mark(), other], runOf([sent('aws', 'claude-haiku-5-5', {})]), sync(), T0 + 1000)).toEqual([other]);
    // No reply, or a refusal for another reason, says nothing about it.
    expect(marksAfterRun(undefined, runOf([sent('aws', 'claude-haiku-5-5', { status: null, ok: false, billed: 'maybe', message: 'No reply within 20 s.' })]), sync(), T0)).toEqual([]);
    expect(marksAfterRun(undefined, runOf([sent('aws', 'claude-haiku-5-5', { status: 403, ok: false, billed: 'no', message: 'HTTP 403: model_not_found' })]), sync(), T0)).toEqual([]);
  });

  it('a sync clears it once a request was served there since, or its price list changed; otherwise it stays 7 days', () => {
    const row = (at: number, group = 'aws') => ({ group, model: 'claude-haiku-5-5', at: iso(at) });
    expect(marksAfterSync([mark()], sync(), [row(T0 - 60_000), row(T0 + 60_000, 'kiro')], T0 + 120_000)).toEqual([mark()]);
    expect(marksAfterSync([mark()], sync(), [row(T0 + 60_000)], T0 + 120_000)).toEqual([]);
    expect(marksAfterSync([mark()], sync(1, 2), [], T0 + 120_000)).toEqual([]);
    expect(marksAfterSync([mark()], sync(1.5), [], T0 + 120_000)).toEqual([]);
    expect(marksAfterSync([mark()], sync(), [], T0 + 7 * 86_400_000)).toEqual([]);
    expect(activeNotServed([mark()], T0 + 7 * 86_400_000 - 1)).toHaveLength(1);
  });
});

const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
const price = (group: string, input: number): GroupModelPrice => ({
  upstreamId: 'p', group, model: 'claude-haiku-5-5', vendor: 'anthropic', catalogModelId: null, billing: 'token',
  listed: { input, output: input * 5 }, real: { input, output: input * 5 }, source: 'pricing_api', observedAt: iso(T0),
});
/** Two provider groups selling the model: aws (cheaper, but it said it does not serve it) and kiro. */
const prices = () => withNotServed([price('aws', 0.5), price('kiro', 1)], [mark()]);

describe('a provider group that does not serve a model is never offered as a source', () => {
  it('marks the price it was given for', () => {
    expect(prices().map(item => item.notServed ?? null)).toEqual([{ at: iso(T0), message: mark().message }, null]);
  });

  it('Compare prices shows it, last, with no cost or margin, never the cheapest', () => {
    const upstream = { id: 'p', name: 'Pine', platform: 'sub2api' } as Upstream;
    const report = compareReport({ upstreams: [{ upstream, prices: prices().map(item => ({ ...item, catalogModelId: 'anthropic/claude-sonnet-5-5' })), multipliers: new Map() }], settings, selling: null, now: new Date(T0) });
    const row = report.rows.find(item => item.catalogModelId === 'anthropic/claude-sonnet-5-5')!;
    expect(row.sources.map(source => [source.group, source.realBlended === null, source.marginPct, source.notServed?.message ?? null])).toEqual([['kiro', false, null, null], ['aws', true, null, mark().message]]);
    expect(row.cheapest).toBe(0);
  });

  it('the chooser lists it last, with why, and never as the cheaper alternative; the verdict leaves it out', () => {
    const own: OwnSnapshot = {
      groups: [{ id: 'g1', name: 'claude', description: '', platform: 'anthropic', multiplier: 1, status: 'active', exclusive: false, subscription: false }],
      prices: [{ groupId: 'g1', group: 'claude', model: 'claude-haiku-5-5', billing: 'token', priceSource: 'group', base: { input: 1, output: 5 }, credits: { input: 1, output: 5 } }],
      accounts: [], usage: [], errors: [], unpriced: [],
    };
    const account: OwnAccount = {
      id: '1', name: 'a1', platform: 'anthropic', type: 'apikey', baseUrl: 'https://pine.example', groupIds: ['g1'], status: 'active', costMultiplier: null, requests: 0, schedulable: true, models: [],
      match: { upstreamId: 'p', upstreamName: 'Pine', group: 'kiro', groupSource: 'manual', reason: 'Chosen by you', via: 'address', route: null },
    };
    const report = marginReport({
      own, accounts: [account], providers: [{ upstreamId: 'p', prices: prices() }],
      refs: [{ upstreamId: 'p', upstreamName: 'Pine', baseUrl: 'https://pine.example', groups: ['aws', 'kiro'] }],
      manual: {}, settings, names: new Map([['p', 'Pine']]), now: new Date(T0), days: 7,
    });
    const row = report.groups[0]!.rows[0]!;
    expect(row.options.map(option => [option.group, option.notServed?.message ?? null])).toEqual([['kiro', null], ['aws', mark().message]]);
    // aws is cheaper than kiro, which serves the group today, but it does not serve the model.
    expect(row.alternative).toBeNull();
    const verdicts = providerVerdicts(report, [{ upstreamId: 'p', upstreamName: 'Pine', prices: 2 }]);
    expect(JSON.stringify(verdicts)).not.toContain('"aws"');
  });
});
