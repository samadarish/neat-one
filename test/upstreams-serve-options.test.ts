import { describe, expect, it } from 'vitest';
import { changeRequestSchema, type ChangeRequest, type DashboardSettings, type GroupModelPrice, type OwnAccount, type ServeOption } from '@kineticrouter/portal-contract/upstreams';
import { marginReport, routingFromSub2Api, type OwnAccountRaw, type OwnSnapshot } from '@kineticrouter/upstream-client';
import { buildPlan, type PlanContext } from '../apps/bff/src/upstreams/plan';

/*
 * Whether you have an account for each provider group that sells a model
 * (ServeOption.account), as the chooser shows it: yes, add (your account
 * there leaves the model out of its list, so choosing it adds the model, as
 * plan.ts planModelRouting does), provider or no. Pure engine, no network.
 */

const NOW = new Date('2026-12-05T12:00:00.000Z');
const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
const price = (group: string): GroupModelPrice => ({
  upstreamId: 'p', group, model: 'm1', vendor: 'unknown', catalogModelId: null, billing: 'token',
  listed: { input: 1, output: 4 }, real: { input: 1, output: 4 }, source: 'pricing_api',
});
const own: OwnSnapshot = {
  groups: [
    { id: 'g1', name: 'claude', description: '', platform: 'anthropic', multiplier: 1.5, status: 'active', exclusive: false, subscription: false },
    { id: 'g2', name: 'codex', description: '', platform: 'openai', multiplier: 1, status: 'active', exclusive: false, subscription: false },
  ],
  prices: [{ groupId: 'g1', group: 'claude', model: 'm1', billing: 'token', priceSource: 'group', base: { input: 3, output: 15 }, credits: { input: 4.5, output: 22.5 } }],
  accounts: [], usage: [], errors: [], unpriced: [],
};
/** One of your accounts at Pine, in claude, buying from `group` (pg unless named). */
const account = (id: string, extra: Partial<OwnAccount> & { group?: string } = {}): OwnAccount => {
  const { group = 'pg', ...rest } = extra;
  return {
    id, name: `a${id}`, platform: 'anthropic', type: 'apikey', baseUrl: 'https://pine.example', groupIds: ['g1'], status: 'active', costMultiplier: null, requests: 0, schedulable: true, models: [],
    match: { upstreamId: 'p', upstreamName: 'Pine', group, groupSource: 'manual', reason: 'Chosen by you', via: 'address', route: null },
    ...rest,
  };
};
const optionsOf = (accounts: OwnAccount[]): Record<string, ServeOption> => {
  const report = marginReport({
    own, accounts, providers: [{ upstreamId: 'p', prices: [price('pg'), price('pg2')] }],
    refs: [{ upstreamId: 'p', upstreamName: 'Pine', baseUrl: 'https://pine.example', groups: ['pg', 'pg2'] }],
    manual: {}, settings, names: new Map([['p', 'Pine']]), now: NOW, days: 7,
  });
  return Object.fromEntries(report.groups[0]!.rows[0]!.options.map(option => [option.group, option]));
};

describe('your account for each provider group that sells a model', () => {
  it('is yes when an account there has the model in its list, or an empty list (every model), as before', () => {
    expect(optionsOf([account('1', { models: ['m1', 'm2'] })]).pg).toMatchObject({ account: 'yes' });
    expect(optionsOf([account('1', { models: [] })]).pg).toMatchObject({ account: 'yes' });
    expect(optionsOf([account('1', { models: ['m1'] })]).pg!.addTo).toBeUndefined();
    // One account there serves it: yes, even with another there that leaves it out.
    expect(optionsOf([account('1', { models: ['m1'] }), account('2', { models: ['m2'] })]).pg).toMatchObject({ account: 'yes' });
  });

  it('is add when your account there is not paused but leaves the model out, naming it and the other groups it is in', () => {
    const options = optionsOf([account('1', { models: ['m2'] }), account('3', { models: ['m2'], groupIds: ['g1', 'g2'] })]);
    expect(options.pg).toMatchObject({ account: 'add', addTo: [{ id: '1', name: 'a1', sharedWith: [] }, { id: '3', name: 'a3', sharedWith: ['codex'] }] });
    // Nothing of yours buys from pg2.
    expect(options.pg2).toMatchObject({ account: 'no' });
    expect(options.pg2!.addTo).toBeUndefined();
  });

  it('counts only accounts Sub2API may send requests to: not paused, not expired, active', () => {
    expect(optionsOf([account('1', { models: ['m2'], schedulable: false })]).pg).toMatchObject({ account: 'no' });
    expect(optionsOf([account('1', { models: ['m1'], schedulable: false })]).pg).toMatchObject({ account: 'no' });
    expect(optionsOf([account('1', { models: ['m2'], expiresAt: '2026-12-01T00:00:00.000Z' })]).pg).toMatchObject({ account: 'no' });
    expect(optionsOf([account('1', { models: ['m2'], status: 'disabled' })]).pg).toMatchObject({ account: 'no' });
    // An account in another of your groups only is not yours here.
    expect(optionsOf([account('1', { models: ['m2'], groupIds: ['g2'] })]).pg).toMatchObject({ account: 'no' });
  });

  it('prefers adding to your account in that provider group over one in another of its groups (provider)', () => {
    expect(optionsOf([account('2', { group: 'pg2', models: ['m1'] })]).pg).toMatchObject({ account: 'provider' });
    expect(optionsOf([account('1', { models: ['m2'] }), account('2', { group: 'pg2', models: ['m1'] })]).pg).toMatchObject({ account: 'add' });
  });
});

/*
 * The chooser (ServeOption.hostFirst), its preview and the plan agree on an
 * account matched to its provider only by its domain: the plan will not touch
 * it, so the chooser never offers that provider group, and says why in the
 * plan's own words.
 */
describe('an account of yours matched to the provider only by its domain', () => {
  const domainOnly = (id: string, extra: Partial<OwnAccount> & { group?: string } = {}) => {
    const made = account(id, { baseUrl: 'https://edge.pine.example', ...extra });
    return { ...made, match: { ...made.match, via: 'domain' as const, groupSource: 'billing_snapshot' as const, reason: 'Same domain' } };
  };
  /** What the plan is worked out from, with the report the chooser shows: the same engine, the same accounts. */
  const contextOf = (given: OwnAccount[]): { context: PlanContext; options: Record<string, ServeOption> } => {
    // Sub2API's ids are numbers, which the plan checks: g1 and g2 become 11 and 12.
    const idOf = (id: string) => ({ g1: '11', g2: '12' })[id] ?? id;
    const accounts = given.map(item => ({ ...item, groupIds: item.groupIds.map(idOf) }));
    const raws: OwnAccountRaw[] = accounts.map(item => ({
      id: item.id, name: item.name, platform: item.platform, type: item.type, baseUrl: item.baseUrl, groupIds: item.groupIds, status: item.status, costMultiplier: null, billingGroup: null,
      schedulable: item.schedulable ?? true, modelMapping: Object.fromEntries(item.models.map(model => [model, model])),
    }));
    const snapshot: OwnSnapshot = { ...own, groups: own.groups.map(group => ({ ...group, id: idOf(group.id), modelRouting: {}, modelRoutingEnabled: false, composite: [] })), prices: own.prices.map(item => ({ ...item, groupId: idOf(item.groupId) })), accounts: raws };
    const report = marginReport({
      own: snapshot, accounts, providers: [{ upstreamId: 'p', prices: [price('pg'), price('pg2')] }],
      refs: [{ upstreamId: 'p', upstreamName: 'Pine', baseUrl: 'https://pine.example', groups: ['pg', 'pg2'] }],
      manual: {}, settings, names: new Map([['p', 'Pine']]), now: NOW, days: 7,
    });
    const context: PlanContext = {
      report, accounts, own: snapshot, routes: routingFromSub2Api(snapshot.groups, accounts, [{ groupId: '11', model: 'm1' }], NOW.getTime()), made: [], mappings: {}, now: NOW.getTime(),
      providers: [{ upstreamId: 'p', upstreamName: 'Pine', platform: 'sub2api', groups: ['pg', 'pg2'], address: 'https://pine.example', addressNote: 'its panel address', signInFailing: false }],
    };
    return { context, options: Object.fromEntries(report.groups[0]!.rows[0]!.options.map(option => [option.group, option])) };
  };
  const plan = (context: PlanContext, request: unknown) => buildPlan(context, changeRequestSchema.parse(request) as ChangeRequest);
  const on = (group: string) => ({ kind: 'model_routing', groupId: '11', model: 'm1', sources: [{ upstreamId: 'p', group, role: 'on' }], allowAddModels: true });
  const REASON = 'Add edge.pine.example to Pine first: a1 is matched to it only by its domain.';

  it('is not offered as “adds the model to your account”: the chooser shows the plan’s reason, and the plan blocks with it', () => {
    const { context, options } = contextOf([domainOnly('1', { models: ['m2'] })]);
    // Still your account there, whose list leaves the model out, but a change may not touch it.
    expect(options.pg).toMatchObject({ account: 'add', hostFirst: REASON });
    expect(plan(context, on('pg')).blocked).toBe(REASON);
    // The other provider group needs a new account, which nothing blocks.
    expect(options.pg2!.hostFirst).toBeUndefined();
    expect(plan(context, on('pg2')).blocked).toBeNull();
  });

  it('blocks keeping it on, or letting Sub2API decide, the same way', () => {
    const { context, options } = contextOf([domainOnly('1', { models: ['m1'] })]);
    expect(options.pg).toMatchObject({ account: 'yes', hostFirst: REASON });
    expect(plan(context, on('pg')).blocked).toBe(REASON);
    expect(plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: null }).blocked).toBe(REASON);
  });

  it('is trusted once matched by a listed address, chosen by you, or made here, and then offered again', () => {
    for (const trusted of [
      account('1', { models: ['m2'] }),
      { ...domainOnly('1', { models: ['m2'] }), match: { ...domainOnly('1').match, groupSource: 'manual' as const } },
      { ...domainOnly('1', { models: ['m2'] }), match: { ...domainOnly('1').match, groupSource: 'created' as const } },
      { ...domainOnly('1', { models: ['m2'] }), madeHere: { at: NOW.toISOString(), keyName: 'kr-1', keyHint: 'sk-…0001', models: ['m2'] } },
    ]) {
      const { context, options } = contextOf([trusted]);
      expect(options.pg).toMatchObject({ account: 'add' });
      expect(options.pg!.hostFirst).toBeUndefined();
      expect(plan(context, on('pg')).blocked).toBeNull();
    }
  });

  it('agrees with the plan on every provider group: switching one on is blocked exactly when the chooser says so, with the same words', () => {
    const cases: OwnAccount[][] = [
      [domainOnly('1', { models: ['m2'] })],
      [domainOnly('1', { models: ['m2'] }), account('2', { group: 'pg2', models: ['m1'] })],
      [account('2', { models: ['m2'] }), domainOnly('1', { group: 'pg2', models: ['m2'] })],
      [domainOnly('1', { models: ['m2'], schedulable: false })],
      [domainOnly('1', { models: ['m2'], groupIds: ['g2'] })],
    ];
    for (const accounts of cases) {
      const { context, options } = contextOf(accounts);
      for (const option of Object.values(options)) {
        const blocked = plan(context, on(option.group)).blocked;
        if (option.hostFirst) expect(blocked).toBe(option.hostFirst);
        else expect(blocked ?? '').not.toMatch(/only by its domain/);
      }
    }
    // A paused account, or one in another of your groups only, is not one a change would touch: nothing to say.
    expect(contextOf([domainOnly('1', { models: ['m2'], schedulable: false })]).options.pg!.hostFirst).toBeUndefined();
    expect(contextOf([domainOnly('1', { models: ['m2'], groupIds: ['g2'] })]).options.pg!.hostFirst).toBeUndefined();
  });
});
