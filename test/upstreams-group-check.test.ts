import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCapabilities, Sub2ApiClient, Sub2ApiError } from '@kineticrouter/sub2api-client';
import type { OwnAccount, ProviderKey, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { keyLogGroups, labelLogs, matchAccount, providerKeys, sub2apiAdapter, type GroupCheck, type OwnAccountRaw, type ProviderRef } from '@kineticrouter/upstream-client';
import { domainOnly } from '../apps/console/src/providers/lib/addresses';
import { createApp } from '../apps/bff/src/app';
import { config } from '../apps/bff/src/config';
import { createSession } from '../apps/bff/src/session-store';
import { OwnSessionExpired, UpstreamsError } from '../apps/bff/src/upstreams/errors';
import { payloadsFor, templateFor } from '../apps/bff/src/upstreams/fixtures/demo';
import { FakeSub2Api } from '../apps/bff/src/upstreams/fixtures/fake-sub2api';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import {
  GROUP_CHECK_BUDGET_MS, GROUP_CHECKS_PER_READ, canGroupCheck, checkDueAt, groupCheckFailure, groupChecksDue, nextGroupCheck, readGroupCheckReply,
} from '../apps/bff/src/upstreams/group-check';
import type { UpstreamParts } from '../apps/bff/src/upstreams/index';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { DemoOwnGateway, GROUP_CHECK_PATH, LiveOwnGateway, groupCheckBody, type OwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { PostgresUpstreamStore } from '../apps/bff/src/upstreams/postgres-store';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore, type UpstreamStore } from '../apps/bff/src/upstreams/store';
import { FixtureTransport, type UpstreamTransport } from '../apps/bff/src/upstreams/transport';

/**
 * Which provider group a hand-made account's key is in, found without asking
 * the owner (asked for on 4 Dec 2026: "anything I created by hand won't map"):
 * A. your Sub2API's group check, which asks a Sub2API provider with the
 *    account's own stored key (POST admin/accounts/upstream-billing-probe/
 *    group-preview, a read that changes nothing);
 * B. the group of the account's key in the provider's own logs, for every
 *    panel type.
 * Every part is a fake: nothing here reaches a network.
 */

vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => ({ remote: { address: '127.0.0.1' } }) }));

const NOW = Date.UTC(2026, 10, 30, 18);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (time: number) => new Date(time).toISOString();
const database = process.env.TEST_UPSTREAMS_DATABASE_URL || process.env.TEST_ANALYTICS_DATABASE_URL;

// ---------------------------------------------------------------- The engines

describe('where an account’s provider group comes from', () => {
  const refs: ProviderRef[] = [
    { upstreamId: 'harbor', upstreamName: 'Harbor Relay', baseUrl: 'https://api.harbor-relay.example', groups: ['default', 'claude-pro', 'codex'] },
    { upstreamId: 'lumen', upstreamName: 'Lumen API', baseUrl: 'https://lumenapi.example', groups: ['default', 'vip', 'svip'] },
    { upstreamId: 'orbit', upstreamName: 'Orbit Gate', baseUrl: 'https://orbitgate.example', groups: ['vip'] },
  ];
  const raw = (baseUrl: string, extra: Partial<OwnAccountRaw> = {}): OwnAccountRaw => ({ id: 'a', name: 'a', platform: 'anthropic', type: 'apikey', baseUrl, groupIds: ['1'], status: 'active', costMultiplier: null, billingGroup: null, ...extra });
  const check = (outcome: GroupCheck['outcome'], group: string | null, extra: Partial<GroupCheck> = {}): GroupCheck => ({
    accountId: 'a', upstreamId: 'harbor', outcome, group, reason: outcome === 'failed' ? 'the key may be refused, or the panel down or slow' : null, at: iso(NOW),
    fingerprint: { baseUrl: 'https://api.harbor-relay.example', updatedAt: null }, ...extra,
  });
  const keyLogs = (group: string, others: string[] = [], name: string | null = 'key-A') => ({ key: '41', name, group, others });
  const harbor = 'https://api.harbor-relay.example';

  it('takes the key’s own answer first: the billing snapshot, then the group check, over your choice, which is kept as a conflict', () => {
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('found', 'codex') })).toMatchObject({
      upstreamId: 'harbor', group: 'codex', groupSource: 'group_check', reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex',
      check: { outcome: 'found', group: 'codex', at: iso(NOW) },
    });
    // The billing snapshot is the key's own answer too, and comes first.
    expect(matchAccount(raw(harbor, { billingGroup: 'claude-pro' }), refs, undefined, { check: check('found', 'codex') })).toMatchObject({ group: 'claude-pro', groupSource: 'billing_snapshot' });
    // Your choice disagrees: the key's answer is used, your choice kept to be cleared or checked.
    expect(matchAccount(raw(harbor), refs, { upstreamId: 'harbor', group: 'default' }, { check: check('found', 'codex') })).toMatchObject({
      group: 'codex', groupSource: 'group_check', conflict: { chosen: 'default' }, reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex, not default as you chose',
    });
    // It agrees: no conflict, and the group stays yours.
    expect(matchAccount(raw(harbor), refs, { upstreamId: 'harbor', group: 'codex' }, { check: check('found', 'codex') })).not.toHaveProperty('conflict');
    // A check about another provider says nothing about this one.
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('found', 'codex', { upstreamId: 'lumen' }) })).toMatchObject({ group: null, groupSource: null });
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('found', 'codex', { upstreamId: 'lumen' }) })).not.toHaveProperty('check');
    // Another of the same provider's addresses (an address switch) keeps the key, so the answer stands until it is asked again.
    expect(matchAccount(raw('https://hk.harbor-relay.example'), refs, undefined, { check: check('found', 'codex') })).toMatchObject({ group: 'codex', groupSource: 'group_check', via: 'domain' });
  });

  it('keeps your choice (not the snapshot or check) as the source when they agree, so a domain-only match stays trusted with changes', () => {
    const edge = 'https://edge.harbor-relay.example';
    const asAccount = (match: OwnAccount['match']): OwnAccount => ({ ...raw(edge), requests: 0, match });
    const bySnapshot = matchAccount(raw(edge, { billingGroup: 'codex' }), refs, { upstreamId: 'harbor', group: 'codex' });
    expect(bySnapshot).toMatchObject({ via: 'domain', group: 'codex', groupSource: 'manual', reason: 'Group chosen by you; Sub2API’s billing snapshot agrees' });
    expect(domainOnly(asAccount(bySnapshot))).toBe(false);
    const byCheck = matchAccount(raw(edge), refs, { upstreamId: 'harbor', group: 'codex' }, { check: check('found', 'codex') });
    expect(byCheck).toMatchObject({ via: 'domain', group: 'codex', groupSource: 'manual', reason: 'Group chosen by you; Sub2API’s check of its key agrees', check: { outcome: 'found', group: 'codex' } });
    expect(domainOnly(asAccount(byCheck))).toBe(false);
    // Without your choice, or against it, the key's answer is the source, and a domain-only match is not trusted.
    expect(domainOnly(asAccount(matchAccount(raw(edge), refs, undefined, { check: check('found', 'codex') })))).toBe(true);
    expect(domainOnly(asAccount(matchAccount(raw(edge), refs, { upstreamId: 'harbor', group: 'default' }, { check: check('found', 'codex') })))).toBe(true);
  });

  it('keeps the group an earlier check found while later checks fail or give no name', () => {
    const lastFound = { group: 'codex', at: iso(NOW - DAY) };
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('failed', null, { lastFound }) })).toMatchObject({
      group: 'codex', groupSource: 'group_check', check: { outcome: 'failed', lastFound },
      reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex. The latest check got no answer, so this is from an earlier one',
    });
    expect(matchAccount(raw(harbor), refs, { upstreamId: 'harbor', group: 'default' }, { check: check('unsupported', null, { lastFound }) })).toMatchObject({
      group: 'codex', groupSource: 'group_check', conflict: { chosen: 'default' },
      reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex, not default as you chose. The latest check gave no group name, so this is from an earlier one',
    });
  });

  it('reads a check’s untranslated group name as the group the sync lists under its English name', () => {
    const translated: ProviderRef[] = [{ ...refs[0]!, groups: ['default', 'Claude Pro', 'codex'], aliases: { 'Claude 专线': 'Claude Pro' } }];
    expect(matchAccount(raw(harbor), translated, undefined, { check: check('found', 'Claude 专线') })).toMatchObject({
      group: 'Claude Pro', groupSource: 'group_check', reason: 'Sub2API asked Harbor Relay with this account’s key: it is in Claude Pro (its untranslated name is “Claude 专线”)',
    });
    // The sync reads both names: groups/available in English, then again with no language.
    const groups = { code: 0, message: 'success', data: [{ id: 7, name: 'Claude Pro', rate_multiplier: 1.2 }, { id: 8, name: 'codex', rate_multiplier: 0.25 }] };
    const ownNames = { code: 0, message: 'success', data: [{ id: 7, name: 'Claude 专线' }, { id: 8, name: 'codex' }] };
    expect(sub2apiAdapter.endpoints.filter(endpoint => endpoint.path === '/api/v1/groups/available').map(endpoint => [endpoint.key, endpoint.language])).toEqual([['groups', undefined], ['groupNames', '']]);
    expect(sub2apiAdapter.normalize({ groups, groupNames: ownNames }, 'harbor').groups.map(group => [group.name, group.ownName])).toEqual([['Claude Pro', 'Claude 专线'], ['codex', undefined]]);
    // An older read without it: no own names, as before.
    expect(sub2apiAdapter.normalize({ groups }, 'harbor').groups.every(group => group.ownName === undefined)).toBe(true);
  });

  it('never guesses from a name the provider’s last sync does not list, whatever the logs or a single group say', () => {
    const unknown = { check: check('found', 'codex-plus'), keyLogs: keyLogs('codex') };
    expect(matchAccount(raw(harbor), refs, undefined, unknown)).toMatchObject({
      group: null, groupSource: null, check: { outcome: 'found', group: 'codex-plus' },
      reason: 'Sub2API says this key is in “codex-plus”, which Harbor Relay’s last sync doesn’t list (it may be new, renamed or named differently there). Sync Harbor Relay, or choose the group.',
    });
    expect(matchAccount(raw('https://orbitgate.example'), refs, undefined, { check: check('found', 'premium', { upstreamId: 'orbit' }) })).toMatchObject({ group: null, groupSource: null });
    // Your choice stays, with the check's name as a note that does not promise a sync fixes it.
    expect(matchAccount(raw(harbor), refs, { upstreamId: 'harbor', group: 'default' }, unknown)).toMatchObject({
      group: 'default', groupSource: 'manual', note: 'Sub2API says this key is in “codex-plus”, which Harbor Relay’s last sync doesn’t list (it may be new, renamed or named differently there). Your choice is used meanwhile.',
    });
  });

  it('never takes an older group from the key’s logs when its newest requests are in a group the sync does not list', () => {
    const lumen = 'https://lumenapi.example';
    const newest = { keyLogs: keyLogs('svip-new', ['vip']) };
    expect(matchAccount(raw(lumen), refs, undefined, newest)).toMatchObject({
      group: null, groupSource: null,
      note: 'Its key key-A’s newest requests are in “svip-new”, which Lumen API’s last sync doesn’t list (it may be new, renamed or named differently there). Sync Lumen API, or choose the group.',
    });
    expect(matchAccount(raw(lumen), refs, { upstreamId: 'lumen', group: 'vip' }, newest)).toMatchObject({
      group: 'vip', groupSource: 'manual', note: 'Its key key-A’s newest requests are in “svip-new”, which Lumen API’s last sync doesn’t list (it may be new, renamed or named differently there). Your choice is used meanwhile.',
    });
    // The panel's only group still counts, with the note.
    expect(matchAccount(raw('https://orbitgate.example'), refs, undefined, { keyLogs: keyLogs('gold') })).toMatchObject({
      group: 'vip', groupSource: 'single_group', note: 'Its key key-A’s newest requests are in “gold”, which Orbit Gate’s last sync doesn’t list (it may be new, renamed or named differently there).',
    });
  });

  it('then your choice, then the key’s logs, then the panel’s only group', () => {
    const lumen = 'https://lumenapi.example';
    expect(matchAccount(raw(lumen), refs, undefined, { keyLogs: keyLogs('vip') })).toMatchObject({ group: 'vip', groupSource: 'key_logs', reason: 'Its key key-A is in vip in Lumen API’s logs' });
    // The key's requests showed more than one group: the newest one's, and the reason says so.
    expect(matchAccount(raw(lumen), refs, undefined, { keyLogs: keyLogs('svip', ['vip', 'default']) })).toMatchObject({
      group: 'svip', groupSource: 'key_logs', reason: 'Its key key-A is in svip in Lumen API’s logs; its older requests also show vip, default',
    });
    // A key with no name is named by its id.
    expect(matchAccount(raw(lumen), refs, undefined, { keyLogs: keyLogs('vip', [], null) }).reason).toBe('Its key 41 is in vip in Lumen API’s logs');
    // Your choice wins over the logs; when they differ, a note says so.
    expect(matchAccount(raw(lumen), refs, { upstreamId: 'lumen', group: 'default' }, { keyLogs: keyLogs('vip') })).toMatchObject({
      group: 'default', groupSource: 'manual', note: 'Its key key-A is in vip in Lumen API’s logs, not default. Check which is right.',
    });
    expect(matchAccount(raw(lumen), refs, { upstreamId: 'lumen', group: 'vip' }, { keyLogs: keyLogs('vip') })).not.toHaveProperty('note');
    // The logs come before the panel's only group; a group the sync does not list is never used.
    expect(matchAccount(raw('https://orbitgate.example'), refs, undefined, { keyLogs: keyLogs('vip') })).toMatchObject({ group: 'vip', groupSource: 'key_logs' });
    expect(matchAccount(raw(lumen), refs, undefined, { keyLogs: keyLogs('gold') })).toMatchObject({ group: null, groupSource: null });
    // The group check outranks the logs.
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('found', 'claude-pro'), keyLogs: keyLogs('codex') })).toMatchObject({ group: 'claude-pro', groupSource: 'group_check' });
  });

  it('keeps Choose… when the provider could not say, and says why', () => {
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('unsupported', null) })).toMatchObject({
      group: null, groupSource: null, check: { outcome: 'unsupported', group: null },
      reason: 'Sub2API asked Harbor Relay with this account’s key, but Harbor Relay gave no group name. So choose which group this account’s key is in',
    });
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('failed', null) })).toMatchObject({
      group: null, check: { outcome: 'failed' },
      reason: 'Sub2API couldn’t get an answer from Harbor Relay with this account’s key (the key may be refused, or the panel down or slow). It tries again later; meanwhile choose which group this account’s key is in',
    });
    // An account Sub2API cannot check says so.
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('unsupported', null, { reason: 'Sub2API can’t check this kind of account' }) }).reason)
      .toBe('Sub2API couldn’t ask Harbor Relay which group this account’s key is in (Sub2API can’t check this kind of account). So choose which group this account’s key is in');
    // The logs still fill it in.
    expect(matchAccount(raw(harbor), refs, undefined, { check: check('failed', null), keyLogs: keyLogs('codex') })).toMatchObject({ group: 'codex', groupSource: 'key_logs', check: { outcome: 'failed' } });
    expect(matchAccount(raw(harbor), refs).reason).toBe('Matched Harbor Relay by address. Sub2API never shows account keys, so choose which group this account’s key is in');
  });

  it('lists each key’s groups, the newest first, and gives an account the group of its key', () => {
    const log = (id: string, at: string, group: string, key: string): UsageLog => ({
      id, upstreamId: 'lumen', at, group, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.001, key: { id: key, name: `key-${key}` },
    });
    const keys = providerKeys([
      log('1', '2026-11-30T10:00:00Z', 'default', '41'), log('2', '2026-11-30T12:00:00Z', 'vip', '41'), log('3', '2026-11-30T11:00:00Z', 'default', '41'),
      log('4', '2026-11-30T09:00:00Z', 'svip', '42'), { ...log('5', '2026-11-30T13:00:00Z', 'gold', '42'), test: true },
    ]);
    expect(keys.map(key => [key.key, key.groups])).toEqual([['41', ['vip', 'default']], ['42', ['svip']]]);
    const account = (id: string, key: string | null, upstreamId: string | null = 'lumen') => ({ id, match: { upstreamId } as OwnAccount['match'], key: key ? { key, name: null, source: 'auto' as const, matched: 3, total: 3, at: iso(NOW) } : null });
    const providers = [{ upstreamId: 'lumen', groups: ['default', 'vip'], keys: keys satisfies ProviderKey[] }];
    expect(keyLogGroups([account('a', '41'), account('b', '42'), account('c', null), account('d', '41', null), account('e', '99')], providers)).toEqual({
      // Its name comes from the provider's list when the account's key has none. svip is not listed: matchAccount then uses no group, never an older one.
      a: { key: '41', name: 'key-41', group: 'vip', others: ['default'] },
      b: { key: '42', name: 'key-42', group: 'svip', others: [] },
    });
    // The newest request first, even in a group the sync does not list.
    const newest = providerKeys([log('6', '2026-11-30T10:00:00Z', 'vip', '41'), log('7', '2026-11-30T12:00:00Z', 'gold', '41')]);
    expect(keyLogGroups([account('a', '41')], [{ upstreamId: 'lumen', keys: newest }])).toEqual({ a: { key: '41', name: 'key-41', group: 'gold', others: ['vip'] } });
  });

  it('reads a key’s group from what the panel wrote, not from the account group a log was counted for, except on a marketplace', () => {
    const log = (id: string, at: string, group: string, extra: Partial<UsageLog> = {}): UsageLog => ({
      id, upstreamId: 'lumen', at, group, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0.001, key: { id: '41', name: 'key-41' }, ...extra,
    });
    // New API: a log in a group the panel does not list counts for your account's group, and says which group it came with.
    const labelled = labelLogs([log('1', '2026-11-30T10:00:00Z', 'vip'), log('2', '2026-11-30T12:00:00Z', 'svip-new')], ['default', 'vip'], 'default');
    expect(labelled.map(item => [item.group, item.labelledFrom])).toEqual([['vip', undefined], ['default', 'svip-new']]);
    expect(providerKeys(labelled)[0]!.groups).toEqual(['svip-new', 'vip']);
    // A marketplace writes a seller channel there and bills your account's group: that group is the key's.
    const market = labelLogs([log('3', '2026-11-30T12:00:00Z', 'Channel ID 7405', { marketplace: { multiplier: 0.8 } })], ['default'], 'default');
    expect(providerKeys(market)[0]!.groups).toEqual(['default']);
  });
});

// ---------------------------------------------------------------- Who is asked, how often, and what an answer means

describe('the group check’s rules', () => {
  const raw = (id: string, extra: Partial<OwnAccountRaw> = {}): OwnAccountRaw => ({ id, name: `a${id}`, platform: 'anthropic', type: 'apikey', baseUrl: 'https://api.harbor-relay.example', groupIds: ['1'], status: 'active', costMultiplier: null, billingGroup: null, updatedAt: iso(NOW - DAY), ...extra });
  const stored = (accountId: string, outcome: GroupCheck['outcome'], at: number, extra: Partial<GroupCheck> = {}): GroupCheck => ({
    accountId, upstreamId: 'harbor', outcome, group: outcome === 'found' ? 'codex' : null, reason: null, at: iso(at), fingerprint: { baseUrl: 'https://api.harbor-relay.example', updatedAt: iso(NOW - DAY) }, ...extra,
  });
  const matched = (upstreamId: string | null, groupSource: OwnAccount['match']['groupSource'] = null): OwnAccount['match'] => ({ upstreamId, upstreamName: upstreamId, group: groupSource ? 'g' : null, groupSource, reason: '', via: 'address', route: null });

  it('asks only accounts Sub2API can check, at a multi-group Sub2API provider, whose group nothing stronger gives', () => {
    expect(canGroupCheck(raw('1'))).toBe(true);
    expect(canGroupCheck(raw('1', { type: 'oauth' }))).toBe(false);
    expect(canGroupCheck(raw('1', { platform: 'composite' }))).toBe(false);
    expect(canGroupCheck(raw('1', { platform: 'antigravity', type: 'upstream' }))).toBe(true);
    expect(canGroupCheck(raw('1', { baseUrl: null }))).toBe(false);
    expect(canGroupCheck(raw('x1'))).toBe(false);
    const specs: Array<[string, OwnAccount['match']]> = [
      ['1', matched('harbor')], ['2', matched('harbor', 'manual')], ['3', matched('harbor', 'single_group')], ['4', matched('lumen')], ['5', matched('harbor', 'group_check')],
      ['6', matched('harbor', 'key_logs')], ['7', matched('pine')], ['8', matched(null)], ['9', matched('harbor')], ['10', matched('harbor')], ['11', matched('harbor', 'created')],
    ];
    const accounts: OwnAccount[] = specs.map(([id, match]) => ({ ...raw(id), requests: 0, match }));
    accounts.find(account => account.id === '10')!.madeHere = { at: iso(NOW), keyName: 'k', keyHint: '…', models: [] };
    const raws = accounts.map(account => raw(account.id, account.id === '9' ? { billingGroup: 'codex' } : {}));
    const providers = [{ upstreamId: 'harbor', platform: 'sub2api', groups: 3 }, { upstreamId: 'lumen', platform: 'newapi', groups: 3 }, { upstreamId: 'pine', platform: 'sub2api', groups: 1 }];
    // Never asked: 1 (no group), 5 (its group came from an earlier check, kept fresh) and 6 (the logs are weaker than the key's own answer).
    expect(groupChecksDue({ accounts, raw: raws, providers, checks: [], now: NOW }).map(item => item.account.id)).toEqual(['1', '5', '6']);
    expect(groupChecksDue({ accounts, raw: raws, providers, checks: [], now: NOW, busy: new Set(['5']) }).map(item => item.account.id)).toEqual(['1', '6']);
  });

  it('keeps a group the key once named fresh, even under your choice or at a provider down to one group, so it never sticks', () => {
    const pine = (id: string) => raw(id, { baseUrl: 'https://pine.example' });
    const accounts: OwnAccount[] = [
      { ...raw('2'), requests: 0, match: matched('harbor', 'manual') },
      { ...raw('3'), requests: 0, match: matched('harbor', 'manual') },
      { ...pine('7'), requests: 0, match: matched('pine', null) },
      { ...pine('8'), requests: 0, match: matched('pine', 'single_group') },
    ];
    const providers = [{ upstreamId: 'harbor', platform: 'sub2api', groups: 3 }, { upstreamId: 'pine', platform: 'sub2api', groups: 1 }];
    const pineCheck = (id: string, extra: Partial<GroupCheck> = {}) => stored(id, 'found', NOW - 2 * DAY, { upstreamId: 'pine', fingerprint: { baseUrl: 'https://pine.example', updatedAt: iso(NOW - DAY) }, ...extra });
    const checks = [
      // 2: you chose a group after the check found one (agreeing or not); 3: your choice, and a check that never found one.
      stored('2', 'found', NOW - 2 * DAY), stored('3', 'failed', NOW - 2 * DAY, { failures: 1 }),
      // 7: a found name the one-group provider no longer lists; 8: a failed re-check that still holds what was found.
      pineCheck('7', { group: 'codex' }), pineCheck('8', { outcome: 'failed', group: null, failures: 1, lastFound: { group: 'codex', at: iso(NOW - 3 * DAY) } }),
    ];
    const due = (now: number) => groupChecksDue({ accounts, raw: accounts.map(account => account.id === '7' || account.id === '8' ? pine(account.id) : raw(account.id)), providers, checks, now }).map(item => item.account.id);
    // The longest overdue first: 8's failure was due an hour after it, 2's and 7's found group a day after.
    expect(due(NOW)).toEqual(['8', '2', '7']);
    // On their usual schedule, not at every read.
    expect(due(NOW - 2 * DAY + 30 * MIN)).toEqual([]);
  });

  it('keeps a found group through failures and empty answers, and counts them for the back-off', () => {
    const found = stored('1', 'found', NOW - DAY);
    const at = iso(NOW);
    const answer = (outcome: GroupCheck['outcome'], upstreamId = 'harbor') => ({ accountId: '1', upstreamId, outcome, group: outcome === 'found' ? 'claude-pro' : null, reason: outcome === 'failed' ? 'the key may be refused, or the panel down or slow' : null, at, fingerprint: found.fingerprint });
    const failed = nextGroupCheck(found, answer('failed'));
    expect(failed).toMatchObject({ outcome: 'failed', failures: 1, lastFound: { group: 'codex', at: iso(NOW - DAY) } });
    const empty = nextGroupCheck(failed, answer('unsupported'));
    expect(empty).toMatchObject({ outcome: 'unsupported', failures: 2, lastFound: { group: 'codex', at: iso(NOW - DAY) } });
    // No group name after a found one waits like a failure, not a week.
    expect(checkDueAt(empty, raw('1'))).toBe(NOW + 2 * HOUR);
    // A found group replaces everything; another provider starts afresh; no name with nothing found before is not a failure.
    expect(nextGroupCheck(empty, answer('found'))).toEqual(answer('found'));
    expect(nextGroupCheck(empty, answer('failed', 'pine'))).toEqual({ ...answer('failed', 'pine'), failures: 1 });
    expect(nextGroupCheck(undefined, answer('unsupported'))).toEqual(answer('unsupported'));
  });

  it('reuses a group for 24 hours, waits a week after no name, and backs off after failures; a changed address is asked at once', () => {
    const account = raw('1');
    expect(checkDueAt(stored('1', 'found', NOW), account)).toBe(NOW + DAY);
    expect(checkDueAt(stored('1', 'unsupported', NOW), account)).toBe(NOW + 7 * DAY);
    expect([1, 2, 3, 5, 6, 9].map(failures => (checkDueAt(stored('1', 'failed', NOW, { failures }), account) - NOW) / HOUR)).toEqual([1, 2, 4, 16, 24, 24]);
    // A new address: at once. A moved updated_at (a new key moves it, and so does every use): a found group within 6 hours, not a day.
    const busy = { ...account, updatedAt: iso(NOW) };
    expect(checkDueAt(stored('1', 'found', NOW), { ...account, baseUrl: 'https://hk.harbor-relay.example' })).toBe(-Infinity);
    expect(checkDueAt(stored('1', 'found', NOW), busy)).toBe(NOW + 6 * HOUR);
    expect(checkDueAt(stored('1', 'unsupported', NOW), busy)).toBe(NOW + 7 * DAY);
    // A busy account keeps its back-off: use moves updated_at all the time.
    expect([1, 3, 5, 9].map(failures => (checkDueAt(stored('1', 'failed', NOW, { failures }), busy) - NOW) / HOUR)).toEqual([1, 4, 16, 24]);
    // Never asked first, then the longest overdue; at most GROUP_CHECKS_PER_READ.
    const many = (count: number): OwnAccount[] => Array.from({ length: count }, (_, index) => ({ ...raw(String(index + 1)), requests: 0, match: matched('harbor') }));
    const checks = [stored('1', 'found', NOW - 2 * DAY), stored('2', 'found', NOW - 3 * DAY), stored('3', 'found', NOW - HOUR), stored('4', 'failed', NOW - 3 * HOUR, { failures: 1 })];
    const providers = [{ upstreamId: 'harbor', platform: 'sub2api', groups: 3 }];
    const due = (accounts: OwnAccount[], limit?: number) => groupChecksDue({ accounts, raw: accounts.map(item => raw(item.id)), providers, checks, now: NOW, ...(limit ? { limit } : {}) }).map(item => item.account.id);
    expect(due(many(9))).toEqual(['5', '6', '7', '8', '9', '2', '1', '4']);
    expect(due(many(9), 6)).toEqual(['5', '6', '7', '8', '9', '2']);
    expect(due(many(30))).toHaveLength(GROUP_CHECKS_PER_READ);
  });

  it('reads a reply’s group name, and nothing else of it', () => {
    expect(readGroupCheckReply({ group_name: ' codex ', group_description: 'ChatGPT Pro accounts.' })).toEqual({ outcome: 'found', group: 'codex' });
    expect(readGroupCheckReply({ code: 0, message: 'success', data: { group_name: 'codex', group_description: '' } })).toEqual({ outcome: 'found', group: 'codex' });
    for (const empty of [{ group_name: '', group_description: '' }, {}, null, { group_name: 'a\nb' }, { group_name: 'x'.repeat(101) }, { group_name: 7 }]) expect(readGroupCheckReply(empty)).toEqual({ outcome: 'unsupported', group: null });
  });

  it('keeps a failure in a few fixed words, and passes your own session’s end on as a read’s', () => {
    const refusal = (status: number, reason?: string, code?: string) => new Sub2ApiError({ status, code: code ?? status, message: 'Provider said: sk-secret-looking-text', ...(reason ? { reason } : {}) });
    const full = { timeoutMs: 6_000 };
    expect(groupCheckFailure(refusal(502, 'UPSTREAM_GROUP_PREVIEW_FAILED'), full)).toEqual({ outcome: 'failed', reason: 'the key may be refused, or the panel down or slow' });
    expect(groupCheckFailure(refusal(502, 'UPSTREAM_GROUP_PREVIEW_INVALID'), full)).toEqual({ outcome: 'failed', reason: 'its reply was not a Sub2API billing reply' });
    expect(groupCheckFailure(refusal(400, 'UPSTREAM_BILLING_PROBE_ACCOUNT_INVALID'), full)).toEqual({ outcome: 'unsupported', reason: 'Sub2API can’t check this kind of account' });
    expect(groupCheckFailure(refusal(404, 'ACCOUNT_NOT_FOUND'), full)).toEqual({ outcome: 'gone' });
    expect(groupCheckFailure(refusal(503, 'UPSTREAM_BILLING_PROBE_UNAVAILABLE'), full)).toMatchObject({ outcome: 'failed', stop: 'read' });
    // An older Sub2API without the route: Gin's own 404, with no reason. Checks stop for a while.
    expect(groupCheckFailure(new Sub2ApiError({ status: 404, message: 'Not Found' }), full)).toEqual({ outcome: 'failed', reason: 'your Sub2API has no group check: it answered 404', stop: 'all' });
    // A timeout that had its full time failed; one cut short by the read's budget is asked again next time.
    const timeout = new Sub2ApiError({ status: 504, code: 'UPSTREAM_TIMEOUT', message: 'The account service took too long to respond.' });
    expect(groupCheckFailure(timeout, full)).toEqual({ outcome: 'failed', reason: 'no reply within 6 seconds' });
    expect(groupCheckFailure(timeout, { timeoutMs: 3_000 })).toEqual({ outcome: 'retry' });
    expect(groupCheckFailure(refusal(429), full)).toMatchObject({ outcome: 'failed', stop: 'read' });
    expect(groupCheckFailure(refusal(500), full)).toEqual({ outcome: 'failed', reason: 'your Sub2API answered 500' });
    // Never the message itself.
    for (const error of [refusal(502, 'UPSTREAM_GROUP_PREVIEW_FAILED'), refusal(500), refusal(400)]) expect(JSON.stringify(groupCheckFailure(error, full))).not.toContain('secret');
    // Your session ended (after the refresh every read gets), or the compliance notice: thrown as a read's.
    expect(() => groupCheckFailure(refusal(401, undefined, 'TOKEN_EXPIRED'), full)).toThrow(Sub2ApiError);
    expect(() => groupCheckFailure(new OwnSessionExpired(refusal(401)), full)).toThrow(Sub2ApiError);
    expect(() => groupCheckFailure(refusal(423), full)).toThrow(expect.objectContaining({ status: 423, code: 'SUB2API_COMPLIANCE_REQUIRED' }));
    expect(() => groupCheckFailure(new TypeError('bug'), full)).toThrow(TypeError);
  });

  it('builds its only body from a positive integer id, and the live gateway sends nothing else', async () => {
    expect(groupCheckBody(103)).toBe('{"account_id":103}');
    for (const bad of [0, -1, 1.5, Number.NaN, '103' as unknown as number, 2 ** 60]) expect(() => groupCheckBody(bad)).toThrow(UpstreamsError);
    const sent: Array<[number, number | undefined]> = [];
    const live = new LiveOwnGateway(async () => ({}), async (accountId, options) => { sent.push([accountId, options?.timeoutMs]); return { group_name: 'codex' }; });
    expect(await live.groupPreview!(103, { timeoutMs: 60_000 })).toEqual({ group_name: 'codex' });
    await expect(live.groupPreview!(-4)).rejects.toMatchObject({ code: 'BAD_ACCOUNT_ID' });
    expect(sent).toEqual([[103, 6_000]]);
    // Without app.ts's check (tests that only read), no account is checked.
    expect(new LiveOwnGateway(async () => ({})).groupPreview).toBeUndefined();
  });
});

// ---------------------------------------------------------------- The BFF on the demo's parts

/** The demo's providers and a sample Sub2API (FakeSub2Api) on a clock that moves only when told. */
async function world(options: { fake?: ConstructorParameters<typeof FakeSub2Api>[0]; gateway?: (sample: DemoOwnGateway) => OwnGateway; transport?: UpstreamTransport } = {}) {
  let clock = NOW;
  const store = new MemoryUpstreamStore();
  const service = new UpstreamService(store, options.transport ?? new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
  await service.seed(NOW);
  const fake = new FakeSub2Api({ now: () => clock, ...options.fake });
  const sample = new DemoOwnGateway(fake);
  const gateway = options.gateway?.(sample) ?? sample;
  const own = new OwnService(service, () => 0, { gateway: () => gateway, demo: true, now: () => clock });
  const refresh = async (advanceMs = 0) => { clock += advanceMs; await own.refresh(clock, true); };
  const tick = (ms: number) => { clock += ms; };
  const asked = () => fake.requests.filter(request => request.path === GROUP_CHECK_PATH).map(request => (request.body as { account_id: number }).account_id);
  const account = async (name: string) => (await own.platform()).accounts.find(item => item.name === name)!;
  const checks = async () => Object.fromEntries((await store.readGroupChecks()).map(check => [check.accountId, check]));
  return { store, service, fake, own, refresh, tick, asked, account, checks, now: () => clock };
}
/** A hand-made account at Harbor, as the owner would make one in Sub2API (a stand-in, never a real key). */
const harborAccount = (name: string, groupIds: number[]) => ({ name, platform: 'anthropic', type: 'apikey', credentials: { base_url: 'https://api.harbor-relay.example', api_key: 'stand-in' }, group_ids: groupIds });

describe('the BFF asks your Sub2API which group a hand-made account’s key is in', () => {
  it('sends exactly {"account_id": <int>} for each hand-made account at a Sub2API provider, keeps the answer and shows it', async () => {
    const w = await world();
    const before = w.fake.revision;
    await w.refresh();
    const sent = w.fake.requests.filter(request => request.path === GROUP_CHECK_PATH);
    // harbor-codex (103) and harbor-claude-spare (111): made by hand, no billing snapshot, Harbor has three groups.
    expect(sent.map(({ method, path, body, headers }) => ({ method, path, body, headers }))).toEqual([
      { method: 'POST', path: 'admin/accounts/upstream-billing-probe/group-preview', body: { account_id: 103 }, headers: undefined },
      { method: 'POST', path: 'admin/accounts/upstream-billing-probe/group-preview', body: { account_id: 111 }, headers: undefined },
    ]);
    // It is a read: Sub2API keeps nothing of it.
    expect(w.fake.revision).toBe(before);
    expect((await w.account('harbor-codex')).match).toMatchObject({
      upstreamId: 'harbor-relay', group: 'codex', groupSource: 'group_check', via: 'domain',
      reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex', check: { outcome: 'found', group: 'codex', at: iso(NOW) },
    });
    expect((await w.account('harbor-claude-spare')).match).toMatchObject({
      group: null, groupSource: null, check: { outcome: 'failed', group: null },
      reason: expect.stringMatching(/^Sub2API couldn’t get an answer from Harbor Relay with this account’s key \(the key may be refused, or the panel down or slow\)/),
    });
    // The billing snapshot still names 102's and 104's group, so they were not asked.
    expect((await w.account('harbor-claude-pro')).match).toMatchObject({ group: 'claude-pro', groupSource: 'billing_snapshot' });
    const kept = await w.checks();
    expect(kept['103']).toEqual({ accountId: '103', upstreamId: 'harbor-relay', outcome: 'found', group: 'codex', reason: null, at: iso(NOW), fingerprint: { baseUrl: 'https://edge.harbor-relay.example', updatedAt: '2026-11-20T08:00:00.000Z' } });
    expect(kept['111']).toMatchObject({ outcome: 'failed', group: null, reason: 'the key may be refused, or the panel down or slow', failures: 1 });
    // Its cost now counts: codex's traffic goes to Harbor's codex group.
    const codex = (await w.own.margins(new Date(NOW))).groups.find(group => group.group.name === 'codex')!;
    expect(codex.group.routing.sources.map(source => `${source.upstreamName} · ${source.group}`)).toEqual(['Harbor Relay · codex']);
  });

  it('reuses a found group for a day and backs off after failures, then asks again', async () => {
    const w = await world();
    await w.refresh();
    expect(w.asked()).toEqual([103, 111]);
    await w.refresh(30 * MIN);
    expect(w.asked()).toEqual([103, 111]);
    // The failure is asked again after an hour, then after two more.
    await w.refresh(31 * MIN);
    expect(w.asked()).toEqual([103, 111, 111]);
    expect((await w.checks())['111']).toMatchObject({ failures: 2 });
    await w.refresh(HOUR + 50 * MIN);
    expect(w.asked()).toHaveLength(3);
    await w.refresh(20 * MIN);
    expect(w.asked()).toEqual([103, 111, 111, 111]);
    // Harbor takes the key again: found, and the failures are forgotten.
    w.fake.setGroupPreview(111, { group: 'claude-pro' });
    await w.refresh(4 * HOUR);
    expect((await w.checks())['111']).toMatchObject({ outcome: 'found', group: 'claude-pro' });
    expect((await w.checks())['111']).not.toHaveProperty('failures');
    expect((await w.account('harbor-claude-spare')).match).toMatchObject({ group: 'claude-pro', groupSource: 'group_check' });
    // A day after its answer, 103 is asked again.
    const count = w.asked().filter(id => id === 103).length;
    await w.refresh(DAY - 6 * HOUR);
    expect(w.asked().filter(id => id === 103).length).toBe(count + 1);
  });

  it('asks again at once after a new address, and within 6 hours after the account changed', async () => {
    const w = await world();
    await w.refresh();
    w.fake.editAccount(103, { credentials: { base_url: 'https://hk.harbor-relay.example' } });
    await w.refresh(MIN);
    expect(w.asked()).toEqual([103, 111, 103]);
    expect((await w.checks())['103']!.fingerprint.baseUrl).toBe('https://hk.harbor-relay.example');
    // A new key moves updated_at (as every use does): asked within 6 hours, meanwhile the answer stands.
    w.fake.setGroupPreview(103, { group: 'default' });
    w.fake.editAccount(103, { notes: 'New key from Harbor' });
    await w.refresh(10 * MIN);
    expect(w.asked().filter(id => id === 103)).toHaveLength(2);
    await w.refresh(5 * HOUR);
    expect(w.asked().filter(id => id === 103)).toHaveLength(2);
    expect((await w.account('harbor-codex')).match.group).toBe('codex');
    await w.refresh(HOUR);
    expect(w.asked().filter(id => id === 103)).toHaveLength(3);
    expect((await w.account('harbor-codex')).match).toMatchObject({ group: 'default', groupSource: 'group_check' });
  });

  it('checks at most 10 accounts per read, two at a time, and the rest on the next reads', async () => {
    let running = 0, most = 0;
    const w = await world({
      gateway: sample => ({
        read: (endpoint, params) => sample.read(endpoint, params),
        groupPreview: async id => {
          running += 1; most = Math.max(most, running);
          try { await new Promise(resolve => setTimeout(resolve, 5)); return await sample.groupPreview(id); } finally { running -= 1; }
        },
      }),
    });
    for (let index = 0; index < 14; index++) await w.fake.request('POST', 'admin/accounts', harborAccount(`harbor-extra-${index}`, [11]));
    await w.refresh();
    expect(w.asked()).toHaveLength(GROUP_CHECKS_PER_READ);
    expect(most).toBe(2);
    await w.refresh(MIN);
    expect(w.asked()).toHaveLength(16);
    expect(new Set(w.asked()).size).toBe(16);
    // Nothing left to ask: a provider that gives no name waits a week.
    await w.refresh(MIN);
    expect(w.asked()).toHaveLength(16);
    expect((await w.checks())['112']).toMatchObject({ outcome: 'unsupported', reason: null });
    expect((await w.account('harbor-extra-0')).match.reason).toBe('Sub2API asked Harbor Relay with this account’s key, but Harbor Relay gave no group name. So choose which group this account’s key is in');
    await w.refresh(7 * DAY);
    expect(w.asked().length).toBeGreaterThan(16);
  });

  it('adds at most about 5 seconds to a read: slow answers wait for the next one', async () => {
    const w = await world({
      gateway: sample => ({
        read: (endpoint, params) => sample.read(endpoint, params),
        groupPreview: async id => { await new Promise(resolve => setTimeout(resolve, 1_300)); return sample.groupPreview(id); },
      }),
    });
    for (let index = 0; index < 6; index++) await w.fake.request('POST', 'admin/accounts', harborAccount(`harbor-slow-${index}`, []));
    const started = Date.now();
    await w.refresh();
    expect(Date.now() - started).toBeLessThan(GROUP_CHECK_BUDGET_MS);
    // Two at once, a new one only with 2.5 s of the budget left: four this time.
    expect(w.asked()).toHaveLength(4);
    await w.refresh(MIN);
    expect(w.asked()).toHaveLength(8);
  }, 20_000);

  it('says when the provider gives no group name, or a name its last sync does not list, and forgets accounts that are gone', async () => {
    const w = await world({ fake: { groupPreviews: { 103: 'unsupported', 111: { group: 'claude-plus' } } } });
    await w.refresh();
    expect((await w.account('harbor-codex')).match).toMatchObject({ group: null, check: { outcome: 'unsupported' }, reason: expect.stringContaining('Harbor Relay gave no group name') });
    expect((await w.account('harbor-claude-spare')).match).toMatchObject({
      group: null, check: { outcome: 'found', group: 'claude-plus' },
      reason: 'Sub2API says this key is in “claude-plus”, which Harbor Relay’s last sync doesn’t list (it may be new, renamed or named differently there). Sync Harbor Relay, or choose the group.',
    });
    await w.fake.request('DELETE', 'admin/accounts/111');
    await w.refresh(MIN);
    expect(Object.keys(await w.checks())).toEqual(['103']);
  });

  it('asks again at once when you choose another group than the key’s answer, keeps that answer over your choice, and stops asking once you choose for an account it could not answer', async () => {
    const w = await world();
    await w.refresh();
    w.tick(MIN);
    await w.own.setAccountGroup('103', { upstreamId: 'harbor-relay', group: 'default' });
    // Asked again at once: the key still says codex, so that is used, and your choice is kept as the conflict.
    expect(w.asked()).toEqual([103, 111, 103]);
    expect((await w.account('harbor-codex')).match).toMatchObject({ group: 'codex', groupSource: 'group_check', conflict: { chosen: 'default' }, check: { at: iso(NOW + MIN) } });
    // The key was moved to another group on Harbor's panel: choosing that group shows it at once, as yours.
    w.fake.setGroupPreview(103, { group: 'claude-pro' });
    await w.own.setAccountGroup('103', { upstreamId: 'harbor-relay', group: 'claude-pro' });
    expect(w.asked()).toEqual([103, 111, 103, 103]);
    expect((await w.account('harbor-codex')).match).toMatchObject({ group: 'claude-pro', groupSource: 'manual', reason: 'Group chosen by you; Sub2API’s check of its key agrees' });
    // Choosing again what the key says asks nothing.
    await w.own.setAccountGroup('103', { upstreamId: 'harbor-relay', group: 'claude-pro' });
    // A check that never found a group: your choice settles it, without asking.
    await w.own.setAccountGroup('111', { upstreamId: 'harbor-relay', group: 'claude-pro' });
    expect((await w.account('harbor-claude-spare')).match).toMatchObject({ group: 'claude-pro', groupSource: 'manual', check: { outcome: 'failed' } });
    expect(w.asked()).toHaveLength(4);
    await w.refresh(2 * DAY);
    // 103 is kept fresh (its key named a group, now agreeing with yours); 111 is settled by your choice.
    expect(w.asked()).toEqual([103, 111, 103, 103, 103]);
  });

  it('keeps an account made here as made here when Sub2API’s billing snapshot agrees', async () => {
    const w = await world();
    // harbor-claude-pro (102) has a billing snapshot of claude-pro: as if this dashboard had made it there (made accounts at Sub2API providers opt in to the snapshot).
    vi.spyOn(w.store, 'listMadeItems').mockResolvedValue([{
      id: 'c1:1', changeId: 'c1', upstreamId: 'harbor-relay', purpose: 'setup', accountId: '102', keyId: '9', state: 'account',
      data: { providerGroup: 'claude-pro', accountName: 'harbor-claude-pro', baseUrl: 'https://api.harbor-relay.example', platform: 'anthropic', groupId: '11', keyName: 'kr-made', keyHint: 'sk-…', createdAt: iso(NOW - DAY) },
    }]);
    await w.refresh();
    expect((await w.account('harbor-claude-pro')).match).toMatchObject({ group: 'claude-pro', groupSource: 'created', reason: 'This dashboard made its key in claude-pro' });
  });

  it('keeps a found group when later checks fail or give no group name, over a choice that disagrees, and keeps asking on the back-off', async () => {
    const w = await world();
    await w.refresh();
    w.fake.setGroupPreview(103, 'failed');
    await w.refresh(DAY + MIN);
    expect(w.asked().filter(id => id === 103)).toHaveLength(2);
    expect((await w.checks())['103']).toMatchObject({ outcome: 'failed', failures: 1, lastFound: { group: 'codex', at: iso(NOW) } });
    expect((await w.account('harbor-codex')).match).toMatchObject({
      group: 'codex', groupSource: 'group_check', check: { outcome: 'failed', lastFound: { group: 'codex', at: iso(NOW) } },
      reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex. The latest check got no answer, so this is from an earlier one',
    });
    expect((await w.own.margins(new Date(NOW))).unmatchedAccounts.map(account => account.name)).not.toContain('harbor-codex');
    // A choice of another group asks again (it fails again): the found group still wins, and your choice is the conflict.
    await w.own.setAccountGroup('103', { upstreamId: 'harbor-relay', group: 'default' });
    expect((await w.checks())['103']).toMatchObject({ outcome: 'failed', failures: 2, lastFound: { group: 'codex' } });
    expect((await w.account('harbor-codex')).match).toMatchObject({ group: 'codex', groupSource: 'group_check', conflict: { chosen: 'default' } });
    // No group name (a blip at Harbor) keeps it too, and is asked again on the back-off, not after a week.
    w.fake.setGroupPreview(103, 'unsupported');
    await w.refresh(2 * HOUR);
    expect(w.asked().filter(id => id === 103)).toHaveLength(4);
    expect((await w.checks())['103']).toMatchObject({ outcome: 'unsupported', failures: 3, lastFound: { group: 'codex' } });
    expect((await w.account('harbor-codex')).match).toMatchObject({ group: 'codex', conflict: { chosen: 'default' } });
    w.fake.setGroupPreview(103, { group: 'codex' });
    await w.refresh(4 * HOUR);
    expect(w.asked().filter(id => id === 103)).toHaveLength(5);
    expect((await w.checks())['103']).toMatchObject({ outcome: 'found', group: 'codex' });
    expect((await w.checks())['103']).not.toHaveProperty('lastFound');
    expect((await w.checks())['103']).not.toHaveProperty('failures');
  });

  it('matches the check’s untranslated group name to the group the sync reads in English', async () => {
    class Translated extends FixtureTransport {
      override async readAll(...args: Parameters<FixtureTransport['readAll']>) {
        const payloads = await super.readAll(...args);
        if (args[0].record.id !== 'harbor-relay') return payloads;
        // Harbor gave its codex group an English name: the sync reads it in English, the group check gets its own.
        const groups = payloads.groups as { data: Array<Record<string, unknown>> };
        return { ...payloads, groupNames: { code: 0, message: 'success', data: groups.data.map(group => group.name === 'codex' ? { ...group, name: 'Codex 专线' } : group) } };
      }
    }
    const w = await world({ transport: new Translated(() => 0), fake: { groupPreviews: { 103: { group: 'Codex 专线' }, 111: 'failed' } } });
    // The sample providers are seeded without it: Harbor's next sync reads both names.
    expect((await w.service.sync('harbor-relay')).groups.find(group => group.name === 'codex')).toMatchObject({ ownName: 'Codex 专线' });
    await w.refresh();
    expect((await w.account('harbor-codex')).match).toMatchObject({
      group: 'codex', groupSource: 'group_check', check: { outcome: 'found', group: 'Codex 专线' },
      reason: 'Sub2API asked Harbor Relay with this account’s key: it is in codex (its untranslated name is “Codex 专线”)',
    });
  });

  it('asks nothing in a change’s fresh read, which runs under the change’s lock: the next page asks', async () => {
    const w = await world();
    await w.refresh();
    w.tick(2 * DAY);
    await w.own.changeWorld({ fresh: true });
    expect(w.asked()).toEqual([103, 111]);
    await w.refresh();
    // The longest overdue first: the failure (due after an hour) before the found group (due after a day).
    expect(w.asked()).toEqual([103, 111, 111, 103]);
  });

  it('fails the read on your own session’s end, as any read’s 401, and keeps nothing for it', async () => {
    const w = await world();
    w.fake.failNext({ method: 'POST', path: GROUP_CHECK_PATH, as: '401', applied: false });
    await expect(w.refresh()).rejects.toMatchObject({ name: 'Sub2ApiError', status: 401 });
    expect((await w.checks())['103']).toBeUndefined();
  });
});

describe('the group of an account’s key, from the provider’s logs (any panel type)', () => {
  it('fills the group in from the key you pick, the newest request’s group first, and notes a choice the logs disagree with', async () => {
    const w = await world();
    await w.refresh();
    expect((await w.own.margins(new Date(NOW))).unmatchedAccounts.map(account => account.name)).toContain('lumen-kimi');
    const platform = await w.own.platform();
    const lumen = platform.providers.find(provider => provider.upstreamId === 'lumen-api')!;
    const pool = lumen.keys!.find(key => key.name === 'kr-pool-1')!;
    const groups = pool.groups!.filter(group => lumen.groups.some(item => item.name === group));
    expect(groups.length).toBeGreaterThan(1);
    await w.own.setAccountKey('107', { upstreamId: 'lumen-api', key: pool.key });
    expect((await w.account('lumen-kimi')).match).toMatchObject({
      group: groups[0], groupSource: 'key_logs', reason: `Its key kr-pool-1 is in ${groups[0]} in Lumen API’s logs; its older requests also show ${groups.slice(1).join(', ')}`,
    });
    expect((await w.own.margins(new Date(NOW))).unmatchedAccounts.map(account => account.name)).not.toContain('lumen-kimi');
    // You chose default for lumen-default (106): the choice stays; when its key's newest group differs, a note says so.
    await w.own.setAccountKey('106', { upstreamId: 'lumen-api', key: pool.key });
    const chosen = (await w.account('lumen-default')).match;
    expect(chosen).toMatchObject({ group: 'default', groupSource: 'manual' });
    if (groups[0] === 'default') expect(chosen).not.toHaveProperty('note');
    else expect(chosen.note).toBe(`Its key kr-pool-1 is in ${groups[0]} in Lumen API’s logs, not default. Check which is right.`);
    // Handing the key back to the automatic match (none in the demo) takes the group away again.
    await w.own.setAccountKey('107', { upstreamId: 'lumen-api', key: null });
    expect((await w.account('lumen-kimi')).match).toMatchObject({ group: null, groupSource: null });
  });
});

// ---------------------------------------------------------------- Live mode, through HTTP and app.ts

const base = '/portal/v1/admin/upstreams';
const profile = { id: '42', role: 'admin', status: 'active', username: 'Administrator', email: 'admin@example.test', avatarUrl: null, balance: '0', concurrency: 1 };
const instances: Array<ReturnType<typeof createApp>> = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) {
    await Promise.all([instance.store.close(), instance.analytics.close(), instance.websiteSettings.close(), instance.playgroundSettings.close(), instance.conversations.close(), instance.authFlows.close(), instance.upstreams.close()]);
  }
});

/**
 * A live BFF with ENABLE_UPSTREAM_WRITES off, whose Sub2ApiClient answers from
 * a FakeSub2Api through a fetch of its own (nothing reaches a network), and
 * one Sub2API provider at Harbor's address with the groups default and pro.
 * `refuse`: requests your Sub2API answers 401 (an ended session) every time.
 */
async function liveServer(fake: FakeSub2Api, refuse: (method: string, path: string) => boolean = () => false) {
  const sent: Array<{ method: string; path: string; body: string | undefined }> = [];
  const client = new Sub2ApiClient('https://account.test/api/v1', async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v1/', '');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    sent.push({ method, path, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    const reply = (data: unknown) => json({ code: 0, message: 'success', data });
    if (path === 'user/profile') return reply(profile);
    if (path === 'auth/refresh') return reply({ access_token: `renewed-${sent.length}-access-token`, refresh_token: `renewed-${sent.length}-refresh-token`, expires_in: 3600 });
    if (refuse(method, path)) return json({ code: 401, message: 'Token has expired', reason: 'TOKEN_EXPIRED' }, 401);
    if (path === 'admin/groups/all' || (path === 'admin/accounts' && method === 'GET') || path === GROUP_CHECK_PATH) {
      try { return reply(await fake.request(method as 'GET' | 'POST', `${path}${url.search}`, body === undefined ? undefined : JSON.parse(body))); } catch (error) {
        const failure = (error instanceof OwnSessionExpired ? error.original : error) as Sub2ApiError;
        return json({ code: failure.status, message: failure.message, ...(failure.reason ? { reason: failure.reason } : {}) }, failure.status);
      }
    }
    if (path === 'admin/accounts/upstream-billing-rates' || /^admin\/groups\/\d+\/composite-routes$/.test(path)) return reply([]);
    if (path === 'admin/channels/model-pricing') return reply({ found: false });
    if (path.startsWith('admin/')) return reply({ items: [], total: 0, page: 1, page_size: 1000, pages: 1 });
    if (path === 'settings/public' || path === 'auth/me') return reply({});
    throw new Error(`Unexpected request to Sub2API: ${method} ${path}`);
  });
  const parts: Partial<UpstreamParts> = {
    transport: { async readAll({ record }, _adapter, now) { return payloadsFor(templateFor(record.platform, record.id), now); } },
    icons: { async get(url) { return { status: 404, contentType: 'text/plain', body: new Uint8Array(), url }; } },
    prober: { async ping() { return { ok: true, ms: 40 }; } },
  };
  const instance = createApp(undefined, { client, analyticsEnabled: false, upstreams: { enabled: true, mode: 'live', writes: false, encryptionKey: 'k'.repeat(24) + '-group-check-sealing-key', parts } });
  instances.push(instance);
  const session = createSession({
    user: profile, tokens: { accessToken: 'admin-access-token', refreshToken: 'admin-refresh-token', expiresAt: Date.now() + 3_600_000 },
    capabilities: readCapabilities({}, { keys: false, profile: false, redeem: false }),
  });
  await instance.store.set(session);
  const headers = { cookie: `${config.sessionCookieName}=${session.id}`, origin: config.portalOrigin, 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const request = (path: string, init: RequestInit = {}) => instance.app.request(`${base}${path}`, { ...init, headers: { ...headers, ...init.headers as Record<string, string> } });
  const created = await request('', { method: 'POST', body: JSON.stringify({
    name: 'Harbor Relay', platform: 'sub2api', baseUrl: 'https://api.harbor-relay.example', auth: { method: 'password', login: 'ops@example.test', password: 'test-only-password' },
    funding: { unit: 'USD', purchases: [{ paid: { amount: 5, currency: 'USD' }, received: 5 }] },
  }) });
  expect(created.status).toBe(201);
  const { data: { id } } = await created.json() as { data: { id: string } };
  await vi.waitFor(async () => expect((await (await request(`/${id}`)).json() as { data: { upstream: { lastSync: { status: string } } } }).data.upstream.lastSync.status).toBe('ok'), { timeout: 10_000 });
  const previews = () => sent.filter(call => call.path === GROUP_CHECK_PATH);
  return { request, sent, previews, id };
}

describe('live mode: the group check through app.ts, with changes switched off', () => {
  it('posts exactly {"account_id": <int>} with the administrator’s session, and shows the group', async () => {
    const fake = new FakeSub2Api({ groupPreviews: { 102: { group: 'pro' }, 103: 'unsupported', 111: 'failed' } });
    const f = await liveServer(fake);
    const response = await f.request('/own/refresh', { method: 'POST' });
    expect(response.status).toBe(200);
    // 102's billing snapshot is not read here, so it is asked too; New API accounts and the OAuth one are not.
    expect(f.previews()).toEqual([
      { method: 'POST', path: GROUP_CHECK_PATH, body: '{"account_id":102}' },
      { method: 'POST', path: GROUP_CHECK_PATH, body: '{"account_id":103}' },
      { method: 'POST', path: GROUP_CHECK_PATH, body: '{"account_id":111}' },
    ]);
    const accounts = ((await response.json()) as { data: { accounts: OwnAccount[] } }).data.accounts;
    const byName = (name: string) => accounts.find(account => account.name === name)!;
    expect(byName('harbor-claude-pro').match).toMatchObject({ group: 'pro', groupSource: 'group_check', reason: 'Sub2API asked Harbor Relay with this account’s key: it is in pro' });
    expect(byName('harbor-codex').match).toMatchObject({ group: null, check: { outcome: 'unsupported' } });
    expect(byName('harbor-claude-spare').match).toMatchObject({ group: null, check: { outcome: 'failed' } });
    // No key or request body anywhere in the reply.
    expect(JSON.stringify(accounts)).not.toMatch(/stand-in|sample-key|account_id/);
    // A page within the minute reads nothing again and asks nothing again.
    expect((await f.request('/own')).status).toBe(200);
    expect(f.previews()).toHaveLength(3);
  });

  it('answers a 401 on the check exactly as a 401 on a read: the session is refreshed once, then the console signs in again', async () => {
    const checked = await liveServer(new FakeSub2Api(), (method, path) => method === 'POST' && path === GROUP_CHECK_PATH);
    const viaCheck = await checked.request('/own/refresh', { method: 'POST' });
    const read = await liveServer(new FakeSub2Api(), (_method, path) => path === 'admin/groups/all');
    const viaRead = await read.request('/own/refresh', { method: 'POST' });
    expect(viaCheck.status).toBe(401);
    expect(viaRead.status).toBe(401);
    expect(((await viaCheck.json()) as { error: { code: string } }).error.code).toBe(((await viaRead.json()) as { error: { code: string } }).error.code);
    // Each check sent, refused, the session refreshed (once for both), sent once more: never a third time, and no new check after.
    const perAccount = new Map<string, number>();
    for (const call of checked.previews()) perAccount.set(call.body!, (perAccount.get(call.body!) ?? 0) + 1);
    expect([...perAccount.values()].every(count => count === 2)).toBe(true);
    expect(perAccount.has('{"account_id":111}')).toBe(false);
    expect(checked.sent.filter(call => call.path === 'auth/refresh')).toHaveLength(1);
    // The read the same way: sent, refreshed, sent once more.
    expect(read.sent.filter(call => call.path === 'admin/groups/all')).toHaveLength(2);
  });

  it('asks again at once, with the administrator’s session, when you choose another group than the key’s answer', async () => {
    const fake = new FakeSub2Api({ groupPreviews: { 102: { group: 'pro' }, 103: 'unsupported', 111: 'failed' } });
    const f = await liveServer(fake);
    expect((await f.request('/own/refresh', { method: 'POST' })).status).toBe(200);
    expect(f.previews()).toHaveLength(3);
    fake.setGroupPreview(102, { group: 'default' });
    const response = await f.request('/own/accounts/102', { method: 'PUT', body: JSON.stringify({ upstreamId: f.id, group: 'default' }) });
    expect(response.status).toBe(200);
    expect(f.previews().slice(3)).toEqual([{ method: 'POST', path: GROUP_CHECK_PATH, body: '{"account_id":102}' }]);
    const accounts = ((await response.json()) as { data: { accounts: OwnAccount[] } }).data.accounts;
    expect(accounts.find(account => account.name === 'harbor-claude-pro')!.match).toMatchObject({ group: 'default', groupSource: 'manual', reason: 'Group chosen by you; Sub2API’s check of its key agrees' });
  });

  it('answers a 502 from Sub2API as that account’s failed check, and the page still loads', async () => {
    const fake = new FakeSub2Api({ groupPreviews: { 102: 'invalid', 103: 'failed', 111: { group: 'default' } } });
    const f = await liveServer(fake);
    const response = await f.request('/own/refresh', { method: 'POST' });
    expect(response.status).toBe(200);
    const accounts = ((await response.json()) as { data: { accounts: OwnAccount[] } }).data.accounts;
    const byName = (name: string) => accounts.find(account => account.name === name)!;
    expect(byName('harbor-claude-pro').match).toMatchObject({ group: null, check: { outcome: 'failed' }, reason: expect.stringContaining('its reply was not a Sub2API billing reply') });
    expect(byName('harbor-codex').match).toMatchObject({ group: null, check: { outcome: 'failed' } });
    expect(byName('harbor-claude-spare').match).toMatchObject({ group: 'default', groupSource: 'group_check' });
  });
});

// ---------------------------------------------------------------- The stores

for (const kind of ['memory', 'postgres'] as const) {
  describe.skipIf(kind === 'postgres' && !database)(`a ${kind} store, for group checks`, () => {
    let store: UpstreamStore;
    let root: Pool | undefined;
    let schema: string | undefined;
    beforeEach(async () => {
      if (kind === 'memory') store = new MemoryUpstreamStore();
      else {
        schema = `kr_upstreams_test_${randomUUID().replaceAll('-', '')}`;
        root = new Pool({ connectionString: database!, connectionTimeoutMillis: 3000 });
        await root.query(`CREATE SCHEMA ${schema}`);
        store = new PostgresUpstreamStore(database!, { searchPath: schema });
        await store.health();
      }
    }, 20_000);
    afterEach(async () => {
      await store?.close();
      if (root) {
        if (!schema || !/^kr_upstreams_test_[a-f0-9]{32}$/.test(schema)) throw new Error('Unsafe test schema');
        await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await root.end();
        root = undefined;
      }
    });

    it('keeps one answer per account, hands out copies, replaces and forgets', async () => {
      const check = (accountId: string, outcome: GroupCheck['outcome'], extra: Partial<GroupCheck> = {}): GroupCheck => ({
        accountId, upstreamId: 'harbor-relay', outcome, group: outcome === 'found' ? 'codex' : null, reason: outcome === 'failed' ? 'the key may be refused, or the panel down or slow' : null,
        at: iso(NOW), fingerprint: { baseUrl: 'https://api.harbor-relay.example', updatedAt: null }, ...extra,
      });
      const edge = { fingerprint: { baseUrl: 'https://edge.harbor-relay.example', updatedAt: '2026-11-20T08:00:00.000Z' } };
      expect(await store.readGroupChecks()).toEqual([]);
      // A failure that still holds the group an earlier check found.
      const held = { failures: 1, lastFound: { group: 'claude-pro', at: iso(NOW - DAY) } };
      await store.saveGroupChecks([check('111', 'failed', held), check('103', 'found', edge)]);
      const kept = await store.readGroupChecks();
      expect(kept).toEqual([check('103', 'found', edge), check('111', 'failed', held)]);
      kept[1]!.lastFound!.group = 'changed, not saved';
      expect((await store.readGroupChecks())[1]!.lastFound).toEqual({ group: 'claude-pro', at: iso(NOW - DAY) });
      kept[0]!.group = 'changed, not saved';
      expect((await store.readGroupChecks())[0]!.group).toBe('codex');
      await store.saveGroupChecks([check('111', 'failed', { failures: 2, upstreamId: 'pine-proxy' })], ['103']);
      expect(await store.readGroupChecks()).toEqual([check('111', 'failed', { failures: 2, upstreamId: 'pine-proxy' })]);
      await store.saveGroupChecks([], ['111', 'never-there']);
      expect(await store.readGroupChecks()).toEqual([]);
      await store.saveGroupChecks([]);
      expect(await store.readGroupChecks()).toEqual([]);
    });
  });
}
