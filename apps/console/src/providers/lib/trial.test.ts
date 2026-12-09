import { describe, expect, it } from 'vitest';
import { trialOpen, trialRefusal } from './trial';

/** The owner's list when maticai was added (7 Dec 2026). */
const trial = { groups: ['44'], accounts: ['52', '53'], providers: ['apikl-bd8909', 'a6api-fbff8a'] };
const maticai = { id: 'maticai-6f2b89', name: 'maticai' };
const LIST = 'isn’t on the trial list (UPSTREAMS_WRITE_ALLOW)';

describe('trial mode before sending', () => {
  it('limits nothing without a list, or with a list that has no entries', () => {
    expect(trialOpen(null)).toBe(true);
    expect(trialOpen(undefined)).toBe(true);
    expect(trialOpen({ groups: [], accounts: [], providers: [] })).toBe(true);
    expect(trialRefusal(null, 'price_test', { providers: [maticai] })).toBeUndefined();
    expect(trialRefusal({ groups: [], accounts: [], providers: [] }, 'setup', { groups: [{ id: '9' }], providers: [maticai] })).toBeUndefined();
  });

  it('a price test or speed test needs its provider on the list', () => {
    expect(trialRefusal(trial, 'price_test', { providers: [maticai] })).toBe(`Trial mode: maticai ${LIST}, so test requests to it are refused. Add provider:maticai-6f2b89 to the list to test it.`);
    expect(trialRefusal(trial, 'price_test', { providers: [{ id: 'apikl-bd8909', name: 'apikl' }] })).toBeUndefined();
  });

  it('a list with no provider entries allows no provider', () => {
    expect(trialRefusal({ groups: ['44'], accounts: [], providers: [] }, 'price_test', { providers: [{ id: 'apikl-bd8909', name: 'apikl' }] })).toMatch(/^Trial mode: apikl isn’t on the trial list/);
    // Nothing a provider part decides is asked of a change that touches no provider.
    expect(trialRefusal({ groups: ['44'], accounts: [], providers: [] }, 'model_routing', { groups: [{ id: '44', name: 'claude' }] })).toBeUndefined();
  });

  it('names what it knows by name, and by id otherwise; the entry to add is always the id', () => {
    expect(trialRefusal(trial, 'price_test', { providers: [{ id: 'maticai-6f2b89' }] })).toBe(`Trial mode: maticai-6f2b89 ${LIST}, so test requests to it are refused. Add provider:maticai-6f2b89 to the list to test it.`);
    expect(trialRefusal(trial, 'price_test', { providers: [{ id: 'maticai-6f2b89', name: '  ' }] })).toMatch(/^Trial mode: maticai-6f2b89 /);
    expect(trialRefusal(trial, 'setup', { groups: [{ id: '12' }] })).toBe(`Trial mode: your group 12 ${LIST}, so set-ups in it are refused. Add group:12 to the list to set up here.`);
  });

  it('a set-up needs its group, and its provider when it makes a new key and account', () => {
    expect(trialRefusal(trial, 'setup', { groups: [{ id: '12', name: 'claude-max' }] })).toBe(`Trial mode: your group claude-max ${LIST}, so set-ups in it are refused. Add group:12 to the list to set up here.`);
    expect(trialRefusal(trial, 'setup', { groups: [{ id: '44', name: 'claude' }] })).toBeUndefined();
    expect(trialRefusal(trial, 'setup', { groups: [{ id: '44', name: 'claude' }], providers: [maticai] })).toBe(`Trial mode: maticai ${LIST}, so no key and account can be set up on it. Add provider:maticai-6f2b89 to the list to use it.`);
    expect(trialRefusal(trial, 'setup', { groups: [{ id: '44', name: 'claude' }], providers: [{ id: 'a6api-fbff8a', name: 'a6api' }] })).toBeUndefined();
  });

  it('a change of who serves a model needs its group', () => {
    expect(trialRefusal(trial, 'model_routing', { groups: [{ id: '12', name: 'claude-max' }] })).toBe(`Trial mode: your group claude-max ${LIST}, so changes to who serves its models are refused. Add group:12 to the list to change them.`);
    expect(trialRefusal(trial, 'model_routing', { groups: [{ id: '44', name: 'claude' }] })).toBeUndefined();
    expect(trialRefusal(trial, 'model_routing', { providers: [maticai] })).toMatch(/so no key and account can be set up on it/);
  });

  it('an address switch needs each account that moves and every group it is in', () => {
    const account = (id: string, groups: string[]) => ({ id, name: `acct-${id}`, groups: groups.map(group => ({ id: group, name: group === '12' ? 'claude-max' : undefined })) });
    expect(trialRefusal(trial, 'accounts_route', { accounts: [account('52', ['44']), account('53', ['44'])] })).toBeUndefined();
    expect(trialRefusal(trial, 'accounts_route', { accounts: [account('52', ['44']), account('54', ['44'])] })).toBe(`Trial mode: acct-54 ${LIST}, so its address can’t be switched. Add account:54 to the list to switch it.`);
    expect(trialRefusal(trial, 'accounts_route', { accounts: [account('52', ['44', '12'])] })).toBe(`Trial mode: acct-52 is in your group claude-max, which ${LIST}, so its address can’t be switched. Add group:12 to the list to switch it.`);
    expect(trialRefusal(trial, 'accounts_route', { accounts: [account('52', ['44', '13'])] })).toMatch(/your group 13, .* Add group:13 /);
    expect(trialRefusal(trial, 'accounts_route', { accounts: [] })).toBeUndefined();
  });
});
