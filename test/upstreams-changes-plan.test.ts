import { describe, expect, it, vi } from 'vitest';
import { changeRequestSchema, type ChangeRequest, type DashboardSettings, type GroupModelPrice, type MarginReport, type OwnAccount, type PriceComponents, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { deriveFromLogs, latestSegment, logChanges, marginReport, priceSeries, providerVerdicts, routingFromSub2Api, unknownCostNames, unknownCostOf, type OwnAccountRaw, type OwnGroupRaw, type OwnSnapshot } from '@kineticrouter/upstream-client';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { MemoryUpstreamStore } from '../apps/bff/src/upstreams/store';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { SIMPLE_MODE_MESSAGE } from '../apps/bff/src/upstreams/errors';
import { AllowList, isRef, keyNameFor, opShape, resolveSymbols, type Op, type StepRecord } from '../apps/bff/src/upstreams/ops';
import { applyOps, buildPlan, foreignRoutingRefs, inverseOps, modelsRemovedHere, targetsOf, tunedSince, type BuiltPlan, type PlanContext } from '../apps/bff/src/upstreams/plan';
import { describeOp } from '../apps/bff/src/upstreams/changes';

let next = 0;
function log(partial: Partial<UsageLog>): UsageLog {
  next += 1;
  return {
    id: `t:${next}`, upstreamId: 't', at: new Date(Date.UTC(2026, 10, 1, 0, next)).toISOString(), group: 'default', model: 'm',
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0, ...partial,
  };
}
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

describe('price changes providers make without notice', () => {
  const at = (day: number, hour = 0) => new Date(Date.UTC(2026, 10, day, hour)).toISOString();
  const ratioLog = (day: number, ratio: number, group = 1) => log({ at: at(day), inputTokens: 1000, outputTokens: 100, chargedQuotaUsd: (1000 + 100 * 5) * ratio * group / 500_000, ratios: { model: ratio, group, completion: 5 } });

  it('works out a price from the logs since the latest change only', () => {
    const logs = [ratioLog(10, 1.75), ratioLog(11, 1.75), ratioLog(20, 2), ratioLog(21, 2)];
    expect(latestSegment(logs).map(item => item.ratios?.model)).toEqual([2, 2]);
    const derived = deriveFromLogs(logs);
    expect(derived.listed).toMatchObject({ input: 4, output: 20 });
    expect(derived.derivation.note).toMatch(/price changed on 2026-11-20/);
  });

  it('dates a change to the first request at the new value, and ignores a one-off blip', () => {
    const logs = [ratioLog(1, 1, 0.8), ratioLog(2, 1, 0.8), ratioLog(3, 1, 1.2), ratioLog(4, 1, 0.8), ratioLog(5, 1, 0.75), ratioLog(6, 1, 0.75)];
    const changes = logChanges(logs);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ at: at(5), group: 'default', model: null, change: { kind: 'multiplier', from: 0.8, to: 0.75 } });
  });

  it('finds every change in the demo, from syncs, logs or both, and marks the silent one', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0));
    const now = Date.UTC(2026, 10, 29, 12);
    await service.seed(now);
    const ownService = new OwnService(service, () => 0);
    await ownService.refresh(now, true);
    const changes = await ownService.changes();
    const find = (upstream: string, group: string, model: string | null) => changes.find(change => change.upstreamId === upstream && change.group === group && change.model === model);
    expect(find('harbor-relay', 'codex', null)).toMatchObject({ change: { kind: 'multiplier', from: 0.2, to: 0.25 }, changePct: 25, evidence: ['sync', 'logs'], affects: [{ groupName: 'codex' }] });
    expect(find('harbor-relay', 'claude-pro', null)?.affects.map(item => item.groupName).sort()).toEqual(['claude', 'claude-max']);
    expect(find('orbit-gate', 'vip', null)).toMatchObject({ changePct: -6.2, evidence: ['logs'], silent: false });
    expect(find('cobalt-hub', 'enterprise', 'claude-opus-5-5')).toMatchObject({ changePct: 6, evidence: ['logs'], silent: true });
    // Lumen shows money in ¥, so its price change is shown in ¥: internal $3.50 → $4.00 is ¥25.55 → ¥29.20.
    expect(find('lumen-api', 'svip', 'claude-opus-5-5')).toMatchObject({ change: { kind: 'price', unit: 'CNY', from: { input: 25.55 }, to: { input: 29.2 } }, changePct: 14.3 });
    expect(find('pine-proxy', 'gemini-pro', null)).toMatchObject({ change: { from: 0.65, to: 0.7 } });
  });
});

describe('price history for the popup', () => {
  it('steps through the multiplier and the model price as each changed', async () => {
    const service = new UpstreamService(new MemoryUpstreamStore(), new FixtureTransport(() => 0));
    await service.seed(Date.UTC(2026, 10, 29, 12));
    // Lumen svip Opus: ×0.6 at ratio 1.75, then ×0.5 (9 days ago), then ratio 2 (5 days ago). Shown in ¥ at 7.3.
    const history = await service.priceHistory('lumen-api', 'svip', 'claude-opus-5-5');
    const inputs = history.steps.map(step => step.listed?.input);
    expect(history.unit).toBe('CNY');
    expect(inputs.slice(0, 3)).toEqual([15.33, 12.775, 14.6]);
    expect(history.steps.map(step => step.multiplier).slice(0, 3)).toEqual([0.6, 0.5, 0.5]);
    expect(history.changes).toHaveLength(2);
  });

  it('builds steps from syncs and logs alike', () => {
    const at = (day: number) => new Date(Date.UTC(2026, 10, day)).toISOString();
    const logs = [1, 2, 6, 7].map(day => log({ at: at(day), group: 'g', model: 'm', inputTokens: 100, outputTokens: 10, chargedQuotaUsd: 1, ratios: { model: 1, group: day < 5 ? 1 : 0.8, completion: 4 } }));
    const steps = priceSeries([], logs, 'g', 'm');
    expect(steps.map(step => [step.at.slice(0, 10), step.multiplier])).toEqual([['2026-11-01', 1], ['2026-11-06', 0.8], ['2026-11-07', 0.8]]);
    expect(steps[0]!.base).toMatchObject({ input: 2, output: 8 });
  });
});

// ---------------------------------------------------------------- Previews on the demo

describe('previews of on, backup and off on the demo', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const lumen = { upstreamId: 'lumen-api', group: 'svip' }, harbor = { upstreamId: 'harbor-relay', group: 'claude-pro' };

  it('routes a model with one PUT whose words say backups take the overflow and outages, and changes nothing', async () => {
    const { own, group, row } = await demo(now);
    const groupId = (await group('claude')).group.id;
    const before = await row('claude', 'claude-sonnet-5-5');
    // Both serve it today, so the cost is a mix of the two.
    expect(before.sources.map(source => source.role)).toEqual(['on', 'on']);
    const plan = await own.plan({ kind: 'model_routing', groupId, model: 'claude-sonnet-5-5', sources: [{ ...lumen, role: 'on' }, { ...harbor, role: 'backup' }] }, now);
    // Both already have an account in the group, so one request does it: the group's routing rule.
    expect(plan.steps.map(step => step.call)).toEqual([`PUT /api/v1/admin/groups/${groupId}`]);
    expect(plan.steps[0]!.text).toBe('In claude, send claude-sonnet-5-5 to Lumen API · svip first, and to Harbor Relay · claude-pro when that one is full or unavailable');
    expect(plan.steps[0]!.note).toMatch(/first while they have room; the group’s other accounts that serve the model take the overflow and outages/);
    expect(plan.effects[0]!.after).toMatchObject({ servedBy: ['Lumen API · svip'], backup: ['Harbor Relay · claude-pro'] });
    expect(plan.effects[0]!.after.cost).toBeLessThan(plan.effects[0]!.before.cost!);
    expect(plan.warnings.join(' ')).toMatch(/saving it there afterwards puts the old routing back/);
    // A preview changes nothing.
    expect((await row('claude', 'claude-sonnet-5-5')).routingMode).toBe('auto');
  });

  it('needs one provider on, keeps a backup to Claude groups, and writes an empty model list out only when ticked', async () => {
    const { own, group } = await demo(now);
    const claude = (await group('claude')).group.id, gemini = (await group('gemini')).group.id;
    await expect(own.plan({ kind: 'model_routing', groupId: claude, model: 'claude-sonnet-5-5', sources: [{ ...harbor, role: 'backup' }] }, now)).rejects.toThrow(/at least one provider/);
    await expect(own.plan({ kind: 'model_routing', groupId: gemini, model: 'gemini-3.8-flash', sources: [{ upstreamId: 'cobalt-hub', group: 'enterprise', role: 'on' }, { upstreamId: 'pine-proxy', group: 'gemini-pro', role: 'backup' }] }, now)).rejects.toThrow(/Claude groups only/);
    // There, off means the model leaves that account's model list. pine-gemini's list is empty (every model), so it is written out in full only when ticked.
    const ask = { kind: 'model_routing' as const, groupId: gemini, model: 'gemini-3.8-flash', sources: [{ upstreamId: 'cobalt-hub', group: 'enterprise', role: 'on' as const }] };
    const untick = await own.plan(ask, now);
    expect(untick.blocked).toMatch(/pine-gemini’s model list is empty, which means every model/);
    const off = await own.plan({ ...ask, allowExplicitList: true }, now);
    expect(off.blocked).toBeNull();
    expect(off.steps).toEqual([expect.objectContaining({ text: 'Take gemini-3.8-flash out of pine-gemini’s model list', call: 'POST /api/v1/admin/accounts/bulk-update' })]);
    expect(off.steps[0]!.note).toMatch(/written out in full/);
  });

  it('leaves a shared account’s model list alone, and says what that means', async () => {
    const { own, group } = await demo(now);
    // harbor-claude-pro serves both claude and claude-max, so switching it off in one must not reach the other.
    const plan = await own.plan({ kind: 'model_routing', groupId: (await group('claude')).group.id, model: 'claude-sonnet-5-5', sources: [{ ...lumen, role: 'on' }] }, now);
    expect(plan.steps.some(step => /model list/.test(step.text))).toBe(false);
    expect(plan.warnings.join(' ')).toMatch(/harbor-claude-pro also serves your claude-max group, so claude-sonnet-5-5 stays in its model list. In claude it then takes claude-sonnet-5-5 only for the overflow and outages/);
  });
});

describe('previews of setting a provider up on the demo', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  const request = (groupId: string, start: 'main' | 'shared' | 'backup' = 'main') => ({ kind: 'setup' as const, upstreamId: 'lumen-api', group: 'svip', groupId, models: ['claude-sonnet-5-5', 'claude-opus-5-5'], start });

  it('shows the key, its check, the account born expired, its pause, one routing PUT, then the switch-on', async () => {
    const { own, group, row, account } = await demo(now);
    const groupId = (await group('claude-max')).group.id;
    expect((await row('claude-max', 'claude-sonnet-5-5')).margin.blended).toBeLessThan(0);
    const plan = await own.plan(request(groupId), now);
    expect(plan.blocked).toBeNull();
    expect(plan.steps.map(step => `${step.on} ${step.call}`)).toEqual([
      'provider POST /api/token/',
      'provider GET /api/token/{the new key}',
      'own POST /api/v1/admin/accounts',
      'own POST /api/v1/admin/accounts/{the new account}/schedulable',
      `own PUT /api/v1/admin/groups/${groupId}`,
      'own PUT /api/v1/admin/accounts/{the new account}',
      'own POST /api/v1/admin/accounts/{the new account}/schedulable',
    ]);
    expect(plan.steps[0]!.text).toBe('Create a key named kr-claude-max-… in its svip group');
    expect(plan.steps[2]!.text).toContain('lumen-api-svip-claude-max-…');
    // The new account uses the provider's fastest address, and is born expired.
    expect(plan.steps[2]!.note).toContain('cdn.lumenapi.example');
    expect(plan.steps[2]!.note).toMatch(/Born expired \(expires_at 1, auto-pause on\)/);
    expect(plan.steps[4]!.text).toBe('In claude-max, send 2 models to Lumen API · svip first while it has room; the providers serving them today take the overflow and outages');
    expect(plan.steps[6]!.text).toBe('Switch the new account on');
    expect(plan.effects.map(effect => effect.after.servedBy)).toEqual([['Lumen API · svip'], ['Lumen API · svip']]);
    expect(plan.effects[0]!.after.marginPct).toBeGreaterThan(0);
    expect(await account('lumen-api-svip-claude-max')).toBeUndefined();
  });

  it('starts shared (no rule) or as a backup (the rule keeps today’s providers)', async () => {
    const { own, group } = await demo(now);
    const groupId = (await group('claude-max')).group.id;
    const shared = await own.plan({ ...request(groupId, 'shared'), models: ['claude-sonnet-5-5'] }, now);
    expect(shared.steps.map(step => step.call)).not.toContain(`PUT /api/v1/admin/groups/${groupId}`);
    expect(shared.steps).toHaveLength(6);
    // The new account has no traffic yet, so it counts at an equal share; sources are listed by share.
    expect([...shared.effects[0]!.after.servedBy].sort()).toEqual(['Harbor Relay · claude-pro', 'Lumen API · svip']);
    // Backup: today's provider keeps the model, so the cost does not move.
    const backup = await own.plan({ ...request(groupId, 'backup'), models: ['claude-sonnet-5-5'] }, now);
    expect(backup.effects[0]!).toMatchObject({ after: { cost: backup.effects[0]!.before.cost, backup: ['Lumen API · svip'] } });
    expect(backup.steps.find(step => step.call === `PUT /api/v1/admin/groups/${groupId}`)!.text).toMatch(/use Lumen API · svip when they are all full or unavailable$/);
  });

  it('will not create a key while the provider’s sign-in fails, or set up what it does not sell', async () => {
    const { own, group } = await demo(now);
    const gemini = (await group('gemini')).group.id;
    // Pine Proxy's sign-in is rejected in the demo, and its default group has no account in your gemini group.
    const plan = await own.plan({ kind: 'setup', upstreamId: 'pine-proxy', group: 'default', groupId: gemini, models: ['gemini-2.5-pro'], start: 'shared' }, now);
    expect(plan.blocked).toMatch(/sign-in is failing/);
    await expect(own.plan({ ...request((await group('codex')).group.id), models: ['gpt-6-luna'] }, now)).rejects.toThrow(/does not offer/);
    // First choice and backup need Model Routing, which only Claude groups have.
    await expect(own.plan({ kind: 'setup', upstreamId: 'lumen-api', group: 'vip', groupId: gemini, models: ['gemini-3.1-pro-high'], start: 'main' }, now)).rejects.toThrow(/Claude groups only/);
  });
});

describe('a set-up preview whose provider’s cost is not known yet', () => {
  const now = Date.UTC(2026, 10, 30, 18);
  /** The demo with one provider group's price for a model not known (as a marketplace's is before any request): its price list entry stays, its cost is gone. */
  async function unpriced(upstreamId: string, group: string, model: string) {
    const made = await demo(now);
    const providers = made.service.providers.bind(made.service);
    vi.spyOn(made.service, 'providers').mockImplementation(async () => (await providers()).map(data => data.upstream.id !== upstreamId ? data : {
      ...data, prices: data.prices.map(price => price.group === group && price.model === model ? { ...price, real: null, byKey: undefined } : price),
    }));
    return made;
  }
  const setup = (groupId: string, start: 'main' | 'shared') => ({ kind: 'setup' as const, upstreamId: 'lumen-api', group: 'svip', groupId, models: ['claude-sonnet-5-5'], start });

  it('lists the new provider whose cost is not known after, and gives no cost or margin that leaves it out', async () => {
    const { own, group } = await unpriced('lumen-api', 'svip', 'claude-sonnet-5-5');
    const groupId = (await group('claude-max')).group.id;
    // Shared: the new account has no traffic yet, so it counts at an equal share beside Harbor Relay, whose cost is known.
    const [shared] = (await own.plan(setup(groupId, 'shared'), now)).effects;
    // Before: Harbor Relay's cost is known, but some of the traffic goes through claude-max-oauth-3, an account with no known provider, so no margin either.
    expect(shared!.before).toMatchObject({ unknownCost: [], servedBy: ['Harbor Relay · claude-pro'], cost: null, marginPct: null });
    expect(shared!.before.unknownShare).toBeGreaterThan(0);
    expect(shared!.after).toMatchObject({ unknownCost: ['Lumen API'], cost: null, marginPct: null });
    expect([...shared!.after.servedBy].sort()).toEqual(['Harbor Relay · claude-pro', 'Lumen API · svip']);
    const [main] = (await own.plan(setup(groupId, 'main'), now)).effects;
    expect(main!.after).toMatchObject({ unknownCost: ['Lumen API'], cost: null, marginPct: null, servedBy: ['Lumen API · svip'] });
  });

  it('lists a provider already serving whose cost is not known, before and after', async () => {
    const { own, group } = await unpriced('harbor-relay', 'claude-pro', 'claude-sonnet-5-5');
    const [effect] = (await own.plan(setup((await group('claude-max')).group.id, 'shared'), now)).effects;
    expect(effect!.before).toMatchObject({ unknownCost: ['Harbor Relay'], cost: null, marginPct: null });
    // Lumen's cost is known, but the blend would leave Harbor Relay out.
    expect(effect!.after).toMatchObject({ unknownCost: ['Harbor Relay'], cost: null, marginPct: null });
  });

  it('lists none, and gives the margin, when every cost is known', async () => {
    const { own, group } = await demo(now);
    // claude: every account there buys from a known provider group.
    const [effect] = (await own.plan(setup((await group('claude')).group.id, 'shared'), now)).effects;
    expect(effect!.before).toMatchObject({ unknownCost: [] });
    expect(effect!.after).toMatchObject({ unknownCost: [] });
    expect(effect!.before.unknownShare ?? 0).toBe(0);
    expect(effect!.after.unknownShare ?? 0).toBe(0);
    expect(effect!.before.marginPct).not.toBeNull();
    expect(effect!.after.marginPct).not.toBeNull();
  });
});

describe('what a row’s cost leaves out (margins engine)', () => {
  const at = new Date('2026-12-06T12:00:00.000Z');
  const settings: DashboardSettings = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
  const offer = (group: string, real: PriceComponents, billing: 'token' | 'per_request' = 'token'): GroupModelPrice => ({
    upstreamId: 'p', group, model: 'm', vendor: 'unknown', catalogModelId: null, billing, listed: real, real, source: 'pricing_api',
  });
  const account = (id: string, group: string | null): OwnAccount => ({
    id, name: `a${id}`, platform: 'anthropic', type: 'apikey', baseUrl: 'https://pine.example', groupIds: ['g1'], status: 'active', costMultiplier: null, requests: 0, schedulable: true, models: [],
    match: group ? { upstreamId: 'p', upstreamName: 'Pine', group, groupSource: 'manual', reason: 'Chosen by you', via: 'address', route: null }
      : { upstreamId: null, upstreamName: null, group: null, groupSource: null, reason: 'No provider matches it', via: null, route: null },
  });
  const reportOf = (billing: 'token' | 'per_request', accounts: OwnAccount[], prices: GroupModelPrice[]) => marginReport({
    own: {
      groups: [{ id: 'g1', name: 'claude', description: '', platform: 'anthropic', multiplier: 1.5, status: 'active', exclusive: false, subscription: false }],
      prices: [{ groupId: 'g1', group: 'claude', model: 'm', billing, priceSource: 'group', base: billing === 'token' ? { input: 3, output: 15 } : { perRequest: 0.1 }, credits: billing === 'token' ? { input: 4.5, output: 22.5 } : { perRequest: 0.15 } }],
      accounts: [], usage: [], errors: [], unpriced: [],
    } satisfies OwnSnapshot,
    accounts, providers: [{ upstreamId: 'p', prices }], refs: [{ upstreamId: 'p', upstreamName: 'Pine', baseUrl: 'https://pine.example', groups: ['a', 'b'] }],
    manual: {}, settings, names: new Map([['p', 'Pine']]), now: at, days: 7,
  });

  it('counts traffic through an account with no known provider, which the blend leaves out', () => {
    const report = reportOf('token', [account('1', 'a'), account('2', null)], [offer('a', { input: 1, output: 4 })]);
    const row = report.groups[0]!.rows[0]!;
    expect(row).toMatchObject({ coverage: 'partial', unknownShare: 50 });
    expect(unknownCostOf(row)).toEqual({ unknownCost: [], unknownShare: 50 });
    // The provider’s page shows today’s margin as not known either.
    const [verdict] = providerVerdicts(report, [{ upstreamId: 'p', upstreamName: 'Pine', prices: 1 }]);
    expect(verdict!.lines[0]!.now).toMatchObject({ cost: null, marginPct: null, unknownCost: [], unknownShare: 50 });
  });

  it('names a provider group priced the other way (per token for a per-call model) as not known', () => {
    const report = reportOf('per_request', [account('1', 'a'), account('2', 'b')], [offer('a', { perRequest: 0.02 }, 'per_request'), offer('b', { input: 0.5, output: 2.5 })]);
    const row = report.groups[0]!.rows[0]!;
    expect(row.coverage).toBe('partial');
    expect(unknownCostNames(row)).toEqual(['Pine · b']);
    const [verdict] = providerVerdicts(report, [{ upstreamId: 'p', upstreamName: 'Pine', prices: 2 }]);
    expect(verdict!.lines[0]!.now).toMatchObject({ cost: null, marginPct: null, unknownCost: ['Pine · b'] });
  });

  it('leaves a complete cost as it was', () => {
    const report = reportOf('token', [account('1', 'a')], [offer('a', { input: 1, output: 4 })]);
    const row = report.groups[0]!.rows[0]!;
    expect(row.coverage).toBe('full');
    expect(unknownCostOf(row)).toEqual({ unknownCost: [], unknownShare: 0 });
    const [verdict] = providerVerdicts(report, [{ upstreamId: 'p', upstreamName: 'Pine', prices: 1 }]);
    expect(verdict!.lines[0]!.now.marginPct).toBe(row.margin.blended);
    expect(verdict!.lines[0]!.now.unknownCost).toBeUndefined();
  });
});

// ---------------------------------------------------------------- Plans on a Sub2API built here

type GroupSpec = { id: string; name: string; platform: string; models: string[]; routing?: Record<string, string[]>; enabled?: boolean; updatedAt?: string; routingMissing?: boolean };
type AccountSpec = {
  id: string; name?: string; groups: string[]; at: [string, string] | null; models?: string[];
  via?: 'address' | 'domain'; source?: 'billing_snapshot' | 'manual' | 'created' | 'single_group';
  schedulable?: boolean; expiresAt?: string | null; ignoresModelList?: boolean; priority?: number; concurrency?: number; loadFactor?: number; platform?: string; baseUrl?: string; madeHere?: boolean;
};
type ProviderSpec = { id: string; name: string; platform: 'sub2api' | 'newapi' | 'oneapi'; groups: string[]; address: string; addresses?: string[]; signInFailing?: boolean; keySlotsLeft?: number };

const NOW = Date.UTC(2026, 11, 4, 12);
const PROVIDERS: ProviderSpec[] = [
  { id: 'p', name: 'Pine', platform: 'sub2api', groups: ['pg1', 'pg2'], address: 'https://p.example', addresses: ['https://p.example', 'https://cdn.p.example'] },
  { id: 'q', name: 'Quill', platform: 'newapi', groups: ['qg'], address: 'https://q.example' },
  { id: 'r', name: 'Reed', platform: 'oneapi', groups: ['default'], address: 'https://r.example' },
];
const CLAUDE: GroupSpec = { id: '11', name: 'claude', platform: 'anthropic', models: ['m1', 'm2', 'm3'] };
const OTHER: GroupSpec = { id: '12', name: 'claude-max', platform: 'anthropic', models: ['m1'] };
const CODEX: GroupSpec = { id: '13', name: 'codex', platform: 'openai', models: ['o1', 'o2'] };
const TRIAL: GroupSpec = { id: '14', name: 'kr-trial', platform: 'anthropic', models: ['m1', 'm2', 'm3'] };

/** A small Sub2API with its accounts matched to providers, as OwnService hands it to a plan. Every provider group offers every model. */
function world(spec: { groups?: GroupSpec[]; accounts?: AccountSpec[]; providers?: ProviderSpec[]; now?: number } & Pick<PlanContext, 'runMode' | 'allow' | 'removed'> = {}): PlanContext {
  const groups = spec.groups ?? [CLAUDE, OTHER, CODEX, TRIAL];
  const providers = spec.providers ?? PROVIDERS;
  const now = spec.now ?? NOW;
  const ownGroups: OwnGroupRaw[] = groups.map(group => ({
    id: group.id, name: group.name, description: '', platform: group.platform, multiplier: 1, status: 'active', exclusive: false, subscription: false,
    modelRouting: structuredClone(group.routing ?? {}), modelRoutingEnabled: group.enabled ?? false, composite: [],
    ...(group.updatedAt ? { updatedAt: group.updatedAt } : {}), ...(group.routingMissing ? { routingMissing: true } : {}),
  }));
  const raws: OwnAccountRaw[] = (spec.accounts ?? []).map(account => {
    const provider = providers.find(item => item.id === account.at?.[0]);
    return {
      id: account.id, name: account.name ?? `a${account.id}`, platform: account.platform ?? groups.find(group => group.id === account.groups[0])?.platform ?? 'anthropic', type: 'apikey',
      baseUrl: account.baseUrl ?? provider?.address ?? null, groupIds: account.groups, status: 'active', costMultiplier: null, billingGroup: null,
      schedulable: account.schedulable ?? true, priority: account.priority ?? null, modelMapping: Object.fromEntries((account.models ?? []).map(model => [model, model])),
      ...(account.concurrency !== undefined ? { concurrency: account.concurrency } : {}), ...(account.loadFactor !== undefined ? { loadFactor: account.loadFactor } : {}),
      ...(account.expiresAt ? { expiresAt: account.expiresAt } : {}), ...(account.ignoresModelList ? { ignoresModelList: true } : {}),
    };
  });
  const accounts: OwnAccount[] = raws.map((raw, index) => {
    const account = spec.accounts![index]!;
    const provider = providers.find(item => item.id === account.at?.[0]);
    const { modelMapping, billingGroup: _billing, ...rest } = raw;
    return {
      ...rest, models: Object.keys(modelMapping ?? {}), requests: 0,
      match: {
        upstreamId: provider?.id ?? null, upstreamName: provider?.name ?? null, group: account.at?.[1] ?? null,
        groupSource: account.at ? account.source ?? 'billing_snapshot' : null, reason: '', via: account.at ? account.via ?? 'address' : null, route: null,
      },
      ...(account.madeHere ? { madeHere: { at: new Date(now).toISOString(), keyName: 'kr-x', keyHint: 'sk-…0000', models: account.models ?? [] } } : {}),
    };
  });
  const sold = groups.flatMap(group => group.models.map(model => ({ groupId: group.id, model })));
  const own: OwnSnapshot = { groups: ownGroups, prices: [], accounts: raws, usage: [], errors: [], unpriced: [] };
  const report = {
    groups: groups.map(group => ({
      group: { ...ownGroups.find(item => item.id === group.id)!, modelCount: group.models.length, routing: { mode: 'auto', sources: [], unknownShare: 0, detail: '' } },
      rows: group.models.map(model => ({
        model, options: providers.flatMap(provider => provider.groups.map(name => ({ upstreamId: provider.id, upstreamName: provider.name, group: name, source: 'pricing_api', real: null, realBlended: 1, marginPct: 20, account: 'yes' }))),
      })),
      realised: {},
    })),
  } as unknown as MarginReport;
  return {
    report, accounts, own, routes: routingFromSub2Api(ownGroups, accounts, sold, now), made: [], mappings: {}, now,
    providers: providers.map(provider => ({
      upstreamId: provider.id, upstreamName: provider.name, platform: provider.platform, groups: provider.groups, address: provider.address, addressNote: 'its panel address', signInFailing: provider.signInFailing ?? false,
      ...(provider.addresses ? { addresses: provider.addresses } : {}), ...(provider.keySlotsLeft !== undefined ? { keySlotsLeft: provider.keySlotsLeft } : {}),
    })),
    ...(spec.runMode ? { runMode: spec.runMode } : {}), ...(spec.allow ? { allow: spec.allow } : {}), ...(spec.removed ? { removed: spec.removed } : {}),
  };
}

const plan = (context: PlanContext, request: unknown): BuiltPlan => buildPlan(context, changeRequestSchema.parse(request) as ChangeRequest);
const kinds = (built: BuiltPlan) => built.ops.map(op => op.kind === 'own.setSchedulable' ? `own.setSchedulable:${op.after}` : op.kind === 'own.updateAccount' ? `own.updateAccount:${op.field}` : op.kind);
const routingOps = (built: BuiltPlan) => built.ops.filter((op): op is Extract<Op, { kind: 'own.setGroupRouting' }> => op.kind === 'own.setGroupRouting');
const on = (upstreamId: string, group: string, role: 'on' | 'backup' = 'on') => ({ upstreamId, group, role });
/** Rules every plan keeps: one op per step, never an empty list or null in routing, no op that changes nothing. */
function sane(built: BuiltPlan): BuiltPlan {
  expect(built.steps).toHaveLength(built.ops.length);
  expect(built.steps.map(step => step.position)).toEqual(built.ops.map((_op, index) => index));
  for (const op of built.ops) {
    if (op.kind === 'own.setGroupRouting') for (const change of Object.values(op.keys)) {
      expect(change.after === null || change.after.length > 0).toBe(true);
      expect(change.after).not.toEqual([]);
    }
    if (op.kind === 'own.updateAccount' && op.field !== 'expires_at') expect(JSON.stringify(op.before)).not.toBe(JSON.stringify(op.after));
    if (op.kind === 'own.setSchedulable') expect(op.before).not.toBe(op.after);
  }
  return built;
}

describe('a set-up, op by op', () => {
  const trial = () => world({ accounts: [] });
  const setup = (extra: Record<string, unknown> = {}) => ({ kind: 'setup', upstreamId: 'p', group: 'pg2', groupId: '14', models: ['m1', 'm2', 'm3'], start: 'main', ...extra });

  it('makes the key, checks it, makes the account born expired and paused, routes every model in one PUT, then switches it on last', () => {
    const built = sane(plan(trial(), setup()));
    expect(built.blocked).toBeNull();
    expect(kinds(built)).toEqual([
      'provider.createKey', 'provider.checkKey', 'own.createAccount', 'own.setSchedulable:false',
      'own.setGroupRouting', 'own.updateAccount:expires_at', 'own.setSchedulable:true',
    ]);
    // One routing op for the group, carrying all three keys.
    const [routing] = routingOps(built);
    expect(Object.keys(routing!.keys)).toEqual(['m1', 'm2', 'm3']);
    expect(routing!.enabled).toEqual({ before: false, after: true });
  });

  it('names what it makes by reference, never by a guessed id', () => {
    const built = plan(trial(), setup());
    const [, check, create, pause, routing, expiry, start] = built.ops as [Op, Op, Op, Op, Op, Op, Op];
    expect(check).toMatchObject({ key: { step: 0, field: 'id' } });
    expect(create).toMatchObject({ key: { step: 0, field: 'id' } });
    for (const op of [pause, expiry, start]) expect(op).toMatchObject({ accountId: { step: 2, field: 'id' } });
    expect(Object.values((routing as Extract<Op, { kind: 'own.setGroupRouting' }>).keys).every(change => change.after!.length === 1 && isRef(change.after![0]))).toBe(true);
    // The preview's placeholders stay out of the ops.
    const placeholders = Object.values(built.previewIds);
    expect(placeholders.length).toBe(2);
    for (const id of placeholders) expect(JSON.stringify(built.ops)).not.toContain(`"${id}"`);
  });

  it('sends what the trick needs, with an Idempotency-Key, and copies nothing when nothing serves those models', () => {
    const built = plan(trial(), setup());
    const create = built.ops[2] as Extract<Op, { kind: 'own.createAccount' }>;
    expect(create).toMatchObject({ priority: 1, concurrency: 10, loadFactor: null, billingProbe: true, baseUrl: 'https://p.example', modelMapping: { m1: 'm1', m2: 'm2', m3: 'm3' }, idempotencyKey: 'kr-{changeId}-s2' });
    expect(built.ops[0]).toMatchObject({ idempotencyKey: 'kr-{changeId}-s0', quota: 'none', expiry: 'never', providerGroup: 'pg2' });
    expect(opShape(create).writes).toMatchObject({ expires_at: 1, auto_pause_on_expired: true, upstream_billing_probe_enabled: true, upstream_billing_group_sync_enabled: false, group_ids: ['14'] });
    expect(opShape(create).writes).not.toHaveProperty('load_factor');
    expect(built.steps[2]!.note).toMatch(/nothing to copy from, so priority 1 and concurrency 10/);
    // A panel near its key limit is named before anything is sent.
    expect(plan(world({ providers: [{ ...PROVIDERS[0]!, keySlotsLeft: 3 }], accounts: [] }), setup()).warnings.join(' ')).toMatch(/Pine lets you make 3 more keys/);
    expect(built.warnings.join(' ')).not.toMatch(/more keys?\./);
  });

  it('names keys and accounts with the change id, within the panels’ limits', () => {
    const sent = (text: string) => resolveSymbols(text, { changeId: 'abcdefghij' });
    const names = (context: PlanContext) => {
      const built = plan(context, setup());
      return { built, key: (built.ops[0] as Extract<Op, { kind: 'provider.createKey' }>).name, account: (built.ops[2] as Extract<Op, { kind: 'own.createAccount' }>).name };
    };
    const plain = names(trial());
    expect(sent(plain.key)).toBe('kr-kr-trial-abcdefghij');
    expect(sent(plain.account)).toBe('pine-pg2-kr-trial-abcdef');
    expect(plain.built.steps[0]!.text).toContain('kr-kr-trial-…');
    // Your group's name is cut to 10 characters, so a third key of one change is at most 26.
    const long = names(world({ groups: [{ ...TRIAL, name: 'Kr Trial Group With A Very Long Name' }] }));
    expect(sent(long.key)).toBe('kr-kr-trial-g-abcdefghij');
    expect(sent(keyNameFor('Kr Trial Group With A Very Long Name', 3))).toHaveLength(26);
    // An account name stays within 100 bytes of [a-z0-9-], however long the names it is made of.
    const longest = sent(names(world({ providers: [{ ...PROVIDERS[0]!, name: 'P'.repeat(120) }], groups: [{ ...TRIAL, name: 'G'.repeat(120) }] })).account);
    expect(longest).toMatch(/^[a-z0-9-]+-abcdef$/);
    expect(Buffer.byteLength(longest)).toBeLessThanOrEqual(100);
  });

  it('copies priority, concurrency and load factor from the accounts serving those models, and needs no key check on One API', () => {
    const context = world({ accounts: [
      { id: '101', groups: ['11'], at: ['p', 'pg1'], priority: 3, concurrency: 8, loadFactor: 5 },
      { id: '102', groups: ['11'], at: ['q', 'qg'], priority: 1, concurrency: 4 },
      { id: '103', groups: ['11'], at: ['p', 'pg2'], priority: 2, concurrency: 20, models: ['m9'] },
    ] });
    const built = sane(plan(context, { kind: 'setup', upstreamId: 'r', group: 'default', groupId: '11', models: ['m1'], start: 'shared' }));
    expect(kinds(built)).toEqual(['provider.createKey', 'own.createAccount', 'own.setSchedulable:false', 'own.updateAccount:expires_at', 'own.setSchedulable:true']);
    expect(built.ops[0]).toMatchObject({ platform: 'oneapi', providerGroup: null, idempotencyKey: null });
    // 103's list leaves m1 out, so only 101 and 102 count.
    expect(built.ops[1]).toMatchObject({ priority: 1, concurrency: 4, loadFactor: 5, billingProbe: false });
  });

  it('refuses First choice and Backup outside Claude groups, and warns of the paid check on an OpenAI account', () => {
    const context = world({ accounts: [] });
    for (const start of ['main', 'backup']) expect(() => plan(context, { ...setup(), groupId: '13', models: ['o1'], start })).toThrow(/Claude groups only/);
    const shared = sane(plan(context, { ...setup(), groupId: '13', models: ['o1'], start: 'shared' }));
    expect(routingOps(shared)).toEqual([]);
    expect(shared.warnings.join(' ')).toMatch(/one paid test request \(\/v1\/responses\)/);
  });

  it('starts as a backup only where something else serves the model', () => {
    const context = world({ accounts: [{ id: '101', groups: ['14'], at: ['q', 'qg'] }] });
    const built = sane(plan(context, { ...setup(), models: ['m1'], start: 'backup' }));
    expect(routingOps(built)[0]!.keys).toEqual({ m1: { before: null, after: ['101'] } });
    expect(plan(world({ accounts: [] }), { ...setup(), models: ['m1'], start: 'backup' }).blocked).toMatch(/Nothing else serves m1/);
  });
});

describe('on, backup and off, op by op', () => {
  it('adds first, routes, switches new accounts on, and takes away last', () => {
    // m1 in claude: Reed (no account yet) on; Pine pg1 off (101 serves it, in this group only).
    const context = world({ accounts: [
      { id: '101', groups: ['11'], at: ['p', 'pg1'], models: ['m1', 'm2', 'm3'] },
      { id: '102', groups: ['11'], at: ['q', 'qg'], models: ['m2'] },
    ] });
    const built = sane(plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('r', 'default')] }));
    expect(built.blocked).toBeNull();
    expect(kinds(built)).toEqual(['provider.createKey', 'own.createAccount', 'own.setSchedulable:false', 'own.setGroupRouting', 'own.updateAccount:expires_at', 'own.setSchedulable:true', 'own.updateAccount:model_mapping']);
    const removal = built.ops.at(-1) as Extract<Op, { kind: 'own.updateAccount'; field: 'model_mapping' }>;
    expect(removal).toMatchObject({ accountId: '101', change: 'remove', models: ['m1'], subtractive: true, before: { m1: 'm1', m2: 'm2', m3: 'm3' }, after: { m2: 'm2', m3: 'm3' } });
    // The new account is what still serves m1 once 101 leaves it, so it is the removal's keeper.
    expect(removal.keepers).toEqual([{ groupId: '11', model: 'm1', accountIds: [{ step: 1, field: 'id' }] }]);
    expect(built.keepers).toEqual(removal.keepers);
  });

  it('blocks a change that would leave a model with nothing serving it, and names the On choice that cannot serve', () => {
    // Pine pg2 on, but its only account is shared and leaves m1 out; Pine pg1 off takes m1 from 101.
    const context = world({ accounts: [
      { id: '101', groups: ['11'], at: ['p', 'pg1'], models: ['m1', 'm2'] },
      { id: '103', groups: ['11', '12'], at: ['p', 'pg2'], models: ['m2'] },
    ] });
    const built = plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg2')] });
    expect(built.blocked).toMatch(/^This would leave m1 with nothing serving it in claude\. Pine · pg2 is on, but a103 also serves your claude-max group and leaves m1 out of its model list\.$/);
  });

  it('removes a rule instead of writing an empty list, and deletes an exact key with an empty list', () => {
    const context = world({
      groups: [{ ...CLAUDE, routing: { m1: ['101'] }, enabled: true }, OTHER, CODEX, TRIAL],
      accounts: [
        { id: '101', groups: ['11'], at: ['p', 'pg1'], models: ['m1', 'm2'] },
        { id: '102', groups: ['11'], at: ['q', 'qg'], models: ['m2'] },
        { id: '103', groups: ['11', '12'], at: ['p', 'pg2'] },
      ],
    });
    // Quill on, but 102 leaves m1 out (no tick): nothing is listed, so the rule goes.
    const built = sane(plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg')] }));
    expect(routingOps(built)[0]!.keys).toEqual({ m1: { before: ['101'], after: null } });
    expect(built.needsConfirm).toEqual([expect.objectContaining({ kind: 'add_models', items: ['Add m1 to a102’s model list (it leaves it out today)'] })]);

    const empty = world({ groups: [{ ...CLAUDE, routing: { m1: [], m2: ['101'] }, enabled: true }], accounts: [{ id: '101', groups: ['11'], at: ['p', 'pg1'] }] });
    const handBack = sane(plan(empty, { kind: 'model_routing', groupId: '11', model: 'm1', sources: null }));
    expect(routingOps(handBack)).toEqual([expect.objectContaining({ keys: { m1: { before: [], after: null } }, enabled: { before: true, after: true } })]);
    // Run on a copy, the last key gone leaves an empty map, never null.
    const last = world({ groups: [{ ...CLAUDE, routing: { m1: ['101'] }, enabled: true }], accounts: [{ id: '101', groups: ['11'], at: ['p', 'pg1'] }] });
    const cleared = plan(last, { kind: 'model_routing', groupId: '11', model: 'm1', sources: null });
    expect(applyOps(last.own, cleared.ops, ref => `new-${ref.step}`).groups[0]!.modelRouting).toEqual({});
  });

  it('warns when a prefix rule covers the model, and when two of them make it random today', () => {
    const accounts: AccountSpec[] = [{ id: '101', groups: ['11'], at: ['p', 'pg1'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }];
    const one = plan(world({ groups: [{ ...CLAUDE, routing: { 'm*': ['102'] }, enabled: true }], accounts }), { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg1'), on('q', 'qg', 'backup')] });
    expect(one.blocked).toBeNull();
    expect(one.warnings.join(' ')).toMatch(/The Model Routing rule m\* in claude covers m1 today\. A rule for m1 alone is written/);
    const two = plan(world({ groups: [{ ...CLAUDE, routing: { 'm*': ['102'], 'm1*': ['102'] }, enabled: true }], accounts }), { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg1'), on('q', 'qg', 'backup')] });
    expect(two.warnings.join(' ')).toMatch(/m1\* and m\* all cover m1 in claude, so Sub2API picks one of them at random today/);
  });

  it('keeps OpenAI groups to On and Off: no rule written, Backup refused, an old rule called ignored', () => {
    const context = world({
      groups: [{ ...CODEX, routing: { o1: ['201'] }, enabled: true }],
      accounts: [{ id: '201', groups: ['13'], at: ['p', 'pg1'], models: ['o1', 'o2'] }, { id: '202', groups: ['13'], at: ['q', 'qg'], models: ['o1'] }],
    });
    expect(() => plan(context, { kind: 'model_routing', groupId: '13', model: 'o1', sources: [on('p', 'pg1'), on('q', 'qg', 'backup')] })).toThrow(/Sub2API 0\.2\.26 keeps a backup in Claude groups only/);
    const built = sane(plan(context, { kind: 'model_routing', groupId: '13', model: 'o1', sources: [on('p', 'pg1')] }));
    expect(routingOps(built)).toEqual([]);
    // 202 served only o1: it goes (paused first), rather than staying paused for nothing.
    expect(kinds(built)).toEqual(['own.setSchedulable:false', 'own.deleteAccount']);
    expect(built.warnings.join(' ')).toMatch(/The Model Routing rule o1 in codex is ignored by Sub2API 0\.2\.26: it applies in Claude groups only/);
  });

  it('gives a made account that is in two groups no model-list or pause op', () => {
    const context = world({ accounts: [
      { id: '105', groups: ['11', '12'], at: ['r', 'default'], models: ['m1'], source: 'created', madeHere: true },
      { id: '101', groups: ['11'], at: ['p', 'pg1'] },
    ] });
    const built = sane(plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg1')] }));
    expect(built.ops.some(op => 'accountId' in op && op.accountId === '105')).toBe(false);
    expect(built.warnings.join(' ')).toMatch(/a105 also serves your claude-max group, so m1 stays in its model list/);
  });

  it('puts a model back only where this dashboard took it out, else asks to add it', () => {
    const accounts: AccountSpec[] = [{ id: '104', groups: ['11'], at: ['q', 'qg'], models: ['m2'] }, { id: '101', groups: ['11'], at: ['p', 'pg1'] }];
    const request = { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg'), on('p', 'pg1')] };
    const asked = sane(plan(world({ accounts }), request));
    expect(asked.ops.some(op => op.kind === 'own.updateAccount')).toBe(false);
    expect(asked.needsConfirm).toEqual([expect.objectContaining({ kind: 'add_models', accountIds: ['104'] })]);
    // The tick names the accounts it is about: not one put back, but a sibling in another provider group that leaves the model out.
    const sibling = sane(plan(world({ accounts: [...accounts, { id: '105', groups: ['11'], at: ['p', 'pg1'], models: ['m2'] }], removed: [{ accountId: '104', model: 'm1' }] }), request));
    expect(sibling.needsConfirm).toEqual([expect.objectContaining({ kind: 'add_models', items: ['Add m1 to a105’s model list (it leaves it out today)'], accountIds: ['105'] })]);
    expect(sibling.steps[0]!.text).toBe('Put m1 back in a104’s model list');
    const putBack = sane(plan(world({ accounts, removed: [{ accountId: '104', model: 'm1' }] }), request));
    expect(putBack.ops[0]).toMatchObject({ kind: 'own.updateAccount', accountId: '104', change: 'add', after: { m1: 'm1', m2: 'm2' } });
    expect(putBack.steps[0]!.text).toBe('Put m1 back in a104’s model list');
    expect(putBack.needsConfirm).toEqual([]);
    const ticked = sane(plan(world({ accounts }), { ...request, allowAddModels: true }));
    expect(ticked.steps[0]!.text).toBe('Add m1 to a104’s model list');
    // The set-up asks the same way.
    const setup = { kind: 'setup', upstreamId: 'q', group: 'qg', groupId: '11', models: ['m1'], start: 'shared' };
    expect(plan(world({ accounts }), setup).needsConfirm.map(item => item.kind)).toEqual(['add_models']);
    expect(plan(world({ accounts, removed: [{ accountId: '104', model: 'm1' }] }), setup).ops[0]).toMatchObject({ kind: 'own.updateAccount', change: 'add' });
  });

  it('writes an empty model list out in full only when ticked, and deletes an account whose last model goes', () => {
    const accounts: AccountSpec[] = [{ id: '101', groups: ['11'], at: ['p', 'pg1'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }];
    const request = { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg')] };
    const asked = plan(world({ accounts }), request);
    expect(asked.blocked).toMatch(/a101’s model list is empty, which means every model/);
    expect(asked.needsConfirm).toEqual([{ kind: 'explicit_list', text: expect.stringMatching(/^Write this account’s model list out in full/), items: ['a101: m2 and m3'] }]);
    const ticked = sane(plan(world({ accounts }), { ...request, allowExplicitList: true }));
    expect(ticked.blocked).toBeNull();
    expect(ticked.ops.find(op => op.kind === 'own.updateAccount')).toMatchObject({ explicit: true, before: {}, after: { m2: 'm2', m3: 'm3' } });

    const last = sane(plan(world({ accounts: [{ id: '106', groups: ['11'], at: ['p', 'pg1'], models: ['m1'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }] }), request));
    expect(last.ops.find(op => op.kind === 'own.setSchedulable')).toMatchObject({ accountId: '106', before: true, after: false, subtractive: true });
    expect(last.ops.some(op => op.kind === 'own.updateAccount')).toBe(false);
    // Paused first, then deleted (asked for on 12 Dec 2026): an account left serving nothing is not kept.
    expect(kinds(last)).toEqual(['own.setGroupRouting', 'own.setSchedulable:false', 'own.deleteAccount']);
    expect(last.ops.at(-1)).toMatchObject({ accountId: '106', accountName: 'a106', identity: { platform: 'anthropic', host: 'p.example', groupIds: ['11'], name: 'a106' }, subtractive: true, keepers: [{ groupId: '11', model: 'm1', accountIds: ['102'] }] });
    expect(last.steps.slice(1).map(step => step.text)).toEqual(['Pause a106: m1 is the last model it serves, so it is deleted', 'Delete the account a106']);
    expect(last.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^A delete cannot be undone\./), 'a106 was made in Sub2API, not here, so its key stays on the provider’s panel.']));
    expect(last.targets).toContain('account:106');
    // A list written out in full with nothing left in it: the account is deleted, and the tick says so.
    const only = plan(world({ groups: [OTHER], accounts: [{ id: '101', groups: ['12'], at: ['p', 'pg1'] }, { id: '102', groups: ['12'], at: ['q', 'qg'] }] }), { ...request, groupId: '12' });
    expect(only.needsConfirm[0]!.items).toEqual(['a101: no other model, so it is deleted']);
  });

  it('refuses Off for a list that serves the model only through a pattern, and for a passthrough account', () => {
    const pattern = plan(world({ accounts: [{ id: '107', groups: ['11'], at: ['p', 'pg1'], models: ['m*'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }] }), { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg')] });
    expect(pattern.blocked).toBe('a107’s model list allows m1 through m*: change it in Sub2API.');
    const passthrough = plan(world({ accounts: [{ id: '208', groups: ['13'], at: ['p', 'pg1'], models: ['o1'], ignoresModelList: true }, { id: '202', groups: ['13'], at: ['q', 'qg'] }] }), { kind: 'model_routing', groupId: '13', model: 'o1', sources: [on('q', 'qg')] });
    expect(passthrough.blocked).toMatch(/a208 ignores its model list \(an OpenAI passthrough account\)/);
  });

  it('will not touch an account matched only by its domain', () => {
    const context = world({ accounts: [{ id: '109', groups: ['11'], at: ['p', 'pg1'], via: 'domain', baseUrl: 'https://edge.p.example' }, { id: '102', groups: ['11'], at: ['q', 'qg'] }] });
    expect(plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg1')] }).blocked).toBe('Add edge.p.example to Pine first: a109 is matched to it only by its domain.');
    expect(plan(context, { kind: 'accounts_route', accountIds: ['109'], url: 'https://cdn.p.example' }).blocked).toMatch(/^Add edge\.p\.example to Pine first/);
  });

  it('changes nothing when it is already so', () => {
    const context = world({ groups: [{ ...CLAUDE, routing: { m1: ['101'] }, enabled: true }], accounts: [{ id: '101', groups: ['11'], at: ['p', 'pg1'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }] });
    expect(plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg1'), on('q', 'qg', 'backup')] }).ops).toEqual([]);
  });

  it('counts an expired account as paused', () => {
    const context = world({ accounts: [{ id: '101', groups: ['11'], at: ['p', 'pg1'], expiresAt: new Date(NOW - 60_000).toISOString() }, { id: '102', groups: ['11'], at: ['q', 'qg'] }] });
    const built = plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg1'), on('q', 'qg', 'backup')] });
    expect(built.ops[0]!.kind).toBe('provider.createKey');
    expect(built.warnings.join(' ')).toMatch(/a101 at Pine · pg1 is paused or expired in claude, so a new account is made/);
  });

  it('targets each routing key, and the group switch only when it flips', () => {
    const accounts: AccountSpec[] = [{ id: '101', groups: ['11'], at: ['p', 'pg1'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }];
    const request = { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('p', 'pg1'), on('q', 'qg', 'backup')] };
    expect(plan(world({ accounts }), request).targets).toEqual(['group:11/model:m1', 'group:11/switch']);
    expect(plan(world({ groups: [{ ...CLAUDE, routing: { m2: ['102'] }, enabled: true }], accounts }), request).targets).toEqual(['group:11/model:m1']);
    expect(targetsOf(plan(world({ accounts: [] }), { kind: 'setup', upstreamId: 'p', group: 'pg2', groupId: '14', models: ['m1'], start: 'main' }).ops, id => isRef(id) ? 'NEW' : id)).toEqual(['account:NEW', 'group:14/model:m1', 'group:14/switch']);
  });
});

describe('what refuses a plan', () => {
  it('refuses ids Sub2API would not take as integers', () => {
    const context = world({ groups: [{ ...CLAUDE, id: 'abc' }], accounts: [{ id: '101', groups: ['abc'], at: ['p', 'pg1'] }, { id: '102', groups: ['abc'], at: ['q', 'qg'] }] });
    expect(plan(context, { kind: 'model_routing', groupId: 'abc', model: 'm1', sources: [on('p', 'pg1'), on('q', 'qg', 'backup')] }).blocked).toBe('This id is not a number Sub2API accepts: abc.');
    const huge = world({ accounts: [{ id: '9007199254740993', groups: ['11'], at: ['p', 'pg1'] }] });
    expect(plan(huge, { kind: 'accounts_route', accountIds: ['9007199254740993'], url: 'https://cdn.p.example' }).blocked).toBe('This id is not a number Sub2API accepts: 9007199254740993.');
  });

  it('in simple mode refuses set-up, Off and routing, but not an address switch', () => {
    const accounts: AccountSpec[] = [{ id: '101', groups: ['11'], at: ['p', 'pg1'], models: ['m1', 'm2'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }];
    for (const context of [world({ accounts, runMode: 'simple' }), world({ accounts, groups: [{ ...CLAUDE, routingMissing: true }, TRIAL] })]) {
      expect(plan(context, { kind: 'setup', upstreamId: 'r', group: 'default', groupId: '11', models: ['m1'], start: 'shared' }).blocked).toBe(SIMPLE_MODE_MESSAGE);
      expect(plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg')] }).blocked).toBe(SIMPLE_MODE_MESSAGE);
      expect(plan(context, { kind: 'accounts_route', accountIds: ['101'], url: 'https://cdn.p.example' }).blocked).toBeNull();
    }
  });

  it('in trial mode refuses what UPSTREAMS_WRITE_ALLOW leaves out, shared groups included', () => {
    const accounts: AccountSpec[] = [{ id: '101', groups: ['11'], at: ['p', 'pg1'] }, { id: '103', groups: ['11', '12'], at: ['p', 'pg2'] }];
    const allow = AllowList.parse(['group:11', 'account:101', 'account:103', 'provider:q']);
    expect(plan(world({ accounts, allow }), { kind: 'accounts_route', accountIds: ['101'], url: 'https://cdn.p.example' }).blocked).toBeNull();
    expect(plan(world({ accounts, allow }), { kind: 'accounts_route', accountIds: ['103'], url: 'https://cdn.p.example' }).blocked).toBe('Trial mode: claude-max (group:12) isn’t on the trial list (UPSTREAMS_WRITE_ALLOW).');
    expect(plan(world({ accounts, allow }), { kind: 'setup', upstreamId: 'p', group: 'pg2', groupId: '14', models: ['m1'], start: 'main' }).blocked).toBe('Trial mode: Pine (provider:p) isn’t on the trial list (UPSTREAMS_WRITE_ALLOW).');
    expect(plan(world({ accounts, allow: AllowList.parse(['group:14', 'provider:p']) }), { kind: 'setup', upstreamId: 'p', group: 'pg2', groupId: '14', models: ['m1'], start: 'main' }).blocked).toBeNull();
  });
});

describe('an address switch', () => {
  const accounts: AccountSpec[] = [{ id: '101', groups: ['11'], at: ['p', 'pg1'], baseUrl: 'https://p.example/v1' }, { id: '102', groups: ['11'], at: ['p', 'pg2'], baseUrl: 'https://cdn.p.example' }];

  it('moves each account by one merge update of base_url, keeping its path, and skips those already there', () => {
    const built = sane(plan(world({ accounts }), { kind: 'accounts_route', accountIds: ['101', '102'], url: 'https://cdn.p.example' }));
    expect(built.ops).toEqual([{ kind: 'own.updateAccount', accountId: '101', accountName: 'a101', groupIds: ['11'], field: 'base_url', before: 'https://p.example/v1', after: 'https://cdn.p.example/v1' }]);
    expect(built.steps[0]).toMatchObject({ text: 'Point a101 at cdn.p.example', call: 'POST /api/v1/admin/accounts/bulk-update' });
    expect(built.warnings.join(' ')).toMatch(/Already at cdn\.p\.example: a102\..*forgets the provider group it last read/);
    expect(built.title).toBe('a101 moved to cdn.p.example');
  });

  it('moves at most 20 accounts, and only to a listed address', () => {
    expect(changeRequestSchema.safeParse({ kind: 'accounts_route', accountIds: Array.from({ length: 21 }, (_item, index) => String(index + 1)), url: 'https://cdn.p.example' }).success).toBe(false);
    expect(() => plan(world({ accounts }), { kind: 'accounts_route', accountIds: ['101'], url: 'https://elsewhere.example' })).toThrow(/elsewhere\.example is not one of Pine’s addresses/);
  });
});

describe('the preview hash', () => {
  const accounts: AccountSpec[] = [{ id: '101', groups: ['11'], at: ['p', 'pg1'], models: ['m1', 'm2'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }];
  const request = { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg')] };

  it('is the same for the same state and request, whatever the clock says', () => {
    const first = plan(world({ accounts }), request).hash;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(plan(world({ accounts }), request).hash).toBe(first);
    expect(plan(world({ accounts, now: NOW + 3_600_000 }), request).hash).toBe(first);
    // A set-up too, although its names and expiries are only known when it is sent.
    const setup = { kind: 'setup', upstreamId: 'p', group: 'pg2', groupId: '14', models: ['m1'], start: 'main' };
    expect(plan(world({ accounts }), setup).hash).toBe(plan(world({ accounts, now: NOW + 86_400_000 }), setup).hash);
  });

  it('changes with a value the plan relied on, the request, or a tick', () => {
    const first = plan(world({ accounts }), request).hash;
    expect(plan(world({ accounts: [{ ...accounts[0]!, models: ['m1', 'm2', 'm3'] }, accounts[1]!] }), request).hash).not.toBe(first);
    expect(plan(world({ accounts, groups: [{ ...CLAUDE, updatedAt: '2026-12-04T11:00:00.000Z' }] }), request).hash).not.toBe(first);
    expect(plan(world({ accounts }), { ...request, model: 'm2' }).hash).not.toBe(first);
    expect(plan(world({ accounts }), { ...request, allowAddModels: true }).hash).not.toBe(first);
  });
});

describe('undo and clean-up', () => {
  /** Steps as stored after a run: the given positions done, with the ids their replies gave. */
  const ran = (built: BuiltPlan, done: number, ids: Record<number, string>): StepRecord[] => built.ops.map((op, position) => ({
    position, op, state: position < done ? 'done' : 'planned', updatedAt: '2026-12-04T12:00:00.000Z',
    ...(ids[position] ? { result: { id: ids[position], name: `made-${position}` } } : {}),
  }));
  const setup = plan(world({ accounts: [] }), { kind: 'setup', upstreamId: 'p', group: 'pg2', groupId: '14', models: ['m1', 'm2'], start: 'main' });

  it('undoes a set-up: pause, routing back, delete the account, then the key', () => {
    const { ops, skipped } = inverseOps(ran(setup, 7, { 0: '9001', 2: '301' }));
    expect(skipped).toEqual([]);
    expect(ops.map(op => op.kind)).toEqual(['own.setSchedulable', 'own.setGroupRouting', 'own.deleteAccount', 'provider.deleteKey']);
    expect(ops[0]).toMatchObject({ accountId: '301', before: true, after: false });
    expect(ops[1]).toMatchObject({ keys: { m1: { before: ['301'], after: null }, m2: { before: ['301'], after: null } }, enabled: { before: true, after: false } });
    expect(ops[2]).toMatchObject({ accountId: '301', identity: { platform: 'anthropic', host: 'p.example', groupIds: ['14'], name: 'made-2' } });
    expect(ops[3]).toMatchObject({ keyId: '9001', name: 'made-0' });
  });

  it('names the account a set-up made by its real name in every undo step, never “{changeId6}” (apikl, 5 Dec 2026)', () => {
    // Its create read the name back: the pause and the delete use it.
    const { ops } = inverseOps(ran(setup, 7, { 0: '9001', 2: '301' }), 'abcdef1234');
    expect(ops.filter(op => op.kind === 'own.setSchedulable' || op.kind === 'own.deleteAccount').map(op => (op as { accountName: string }).accountName)).toEqual(['made-2', 'made-2']);
    // Its id was found, but not its name: the planned name with this change's id put in.
    const found = ran(setup, 7, { 0: '9001' }).map(step => step.position === 2 ? { ...step, result: { id: '301' } } : step);
    const named = inverseOps(found, 'abcdef1234').ops;
    const pause = named.find(op => op.kind === 'own.setSchedulable') as Extract<Op, { kind: 'own.setSchedulable' }>;
    expect(pause.accountName).toMatch(/-abcdef$/);
    expect(JSON.stringify(named)).not.toContain('{changeId');
    expect(named.map(op => describeOp(op).text).join(' ')).toContain(`Pause ${pause.accountName}`);
    // A name still holding the placeholder is never shown as such.
    expect(describeOp({ kind: 'own.setSchedulable', accountId: '301', accountName: 'pine-pg2-claude-{changeId6}', before: true, after: false, groupIds: ['14'] }).text).toBe('Pause pine-pg2-claude-…');
  });

  it('cleans up a set-up that stopped after the account: pause, delete it, delete the key', () => {
    const { ops } = inverseOps(ran(setup, 4, { 0: '9001', 2: '301' }));
    expect(ops.map(op => op.kind)).toEqual(['own.setSchedulable', 'own.deleteAccount', 'provider.deleteKey']);
  });

  it('undoes On (new) with Off by putting the model back first', () => {
    const context = world({ accounts: [{ id: '101', groups: ['11'], at: ['p', 'pg1'], models: ['m1', 'm2'] }] });
    const built = plan(context, { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('r', 'default')] });
    const { ops } = inverseOps(ran(built, built.ops.length, { 0: 'k1', 1: '301' }));
    expect(ops.map(op => op.kind === 'own.updateAccount' ? `${op.kind}:${op.change}` : op.kind)).toEqual(['own.updateAccount:add', 'own.setSchedulable', 'own.setGroupRouting', 'own.deleteAccount', 'provider.deleteKey']);
    expect(ops[0]).toMatchObject({ accountId: '101', before: { m2: 'm2' }, after: { m1: 'm1', m2: 'm2' } });
  });

  it('finds the rules it did not write, what was tuned since, and what this dashboard took out', () => {
    const groups = world({ groups: [{ ...CLAUDE, routing: { m1: ['301'], m2: ['301', '101'] } }] }).own.groups;
    expect(foreignRoutingRefs(groups, '301', [{ groupId: '11', key: 'm1' }])).toEqual([{ groupId: '11', groupName: 'claude', key: 'm2' }]);
    const now: OwnAccountRaw = { id: '301', name: 'x', platform: 'anthropic', type: 'apikey', baseUrl: null, groupIds: ['14'], status: 'active', costMultiplier: null, billingGroup: null, modelMapping: { m1: 'm1' }, priority: 1, concurrency: 20 };
    expect(tunedSince({ modelMapping: { m1: 'm1' }, priority: 1, concurrency: 10, loadFactor: null }, now)).toEqual([{ object: 'x', field: 'concurrency', expected: '10', now: '20' }]);
    const removal = plan(world({ accounts: [{ id: '101', groups: ['11'], at: ['p', 'pg1'], models: ['m1', 'm2'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }] }), { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg')] });
    const steps = ran(removal, removal.ops.length, {});
    expect(modelsRemovedHere([{ state: 'applied', steps }])).toEqual([{ accountId: '101', model: 'm1' }]);
    expect(modelsRemovedHere([{ state: 'undone', steps }])).toEqual([]);
  });
});

// ---------------------------------------------------------------- Deleting accounts that serve nothing (12 Dec 2026)

describe('deleting accounts that serve nothing', () => {
  /** What the change service hands a plan for an account this dashboard made, with its key on Pine. */
  const madeHere = (id: string, keyId = 'k-9') => ({
    account: { id, name: `a${id}`, platform: 'anthropic', baseUrl: 'https://p.example', groupId: '11', upstreamId: 'p', group: 'pg1', keyId, models: ['m1'], createdAt: '2026-12-01T00:00:00.000Z' },
    key: { id: keyId, upstreamId: 'p', group: 'pg1', name: 'kr-claude-abc', hint: 'sk-…ab12' },
  });
  const off = { kind: 'model_routing', groupId: '11', model: 'm1', sources: [on('q', 'qg')] };

  it('deletes the key it made for an account whose last model is switched off, after every rule naming the account is written without it', () => {
    const context = { ...world({
      groups: [{ ...CLAUDE, routing: { m1: ['106', '102'], m2: ['106'] }, enabled: true }, { ...OTHER, routing: { m1: ['106'] }, enabled: true }],
      accounts: [{ id: '106', groups: ['11'], at: ['p', 'pg1'], models: ['m1'], source: 'created', madeHere: true }, { id: '102', groups: ['11'], at: ['q', 'qg'] }],
    }), made: [madeHere('106')] };
    const built = sane(plan(context, off));
    expect(built.blocked).toBeNull();
    expect(kinds(built)).toEqual(['own.setGroupRouting', 'own.setGroupRouting', 'own.setSchedulable:false', 'own.deleteAccount', 'provider.deleteKey']);
    // Its own group: the model's rule and the other rule naming it, in the one PUT. claude-max names it too, though it is not in it.
    expect(routingOps(built).map(op => [op.groupId, op.keys, op.enabled])).toEqual([
      ['11', { m1: { before: ['106', '102'], after: ['102'] }, m2: { before: ['106'], after: null } }, { before: true, after: true }],
      ['12', { m1: { before: ['106'], after: null } }, { before: true, after: true }],
    ]);
    expect(built.steps[1]!.text).toBe('Take a106 out of claude-max’s Model Routing');
    expect(built.ops.at(-1)).toEqual({ kind: 'provider.deleteKey', upstreamId: 'p', upstreamName: 'Pine', platform: 'sub2api', keyId: 'k-9', name: 'kr-claude-abc' });
    expect(built.steps.at(-1)).toMatchObject({ on: 'provider', where: 'Pine', text: 'Delete the key kr-claude-abc, made here for a106', call: 'DELETE /api/v1/keys/k-9' });
    expect(built.upstreamIds).toContain('p');
    expect(built.warnings.join(' ')).not.toMatch(/made in Sub2API, not here/);
    // The preview's "after": gone, and no rule names it.
    const after = applyOps(context.own, built.ops, () => 'new');
    expect(after.accounts.map(account => account.id)).toEqual(['102']);
    expect(after.groups.map(group => group.modelRouting)).toEqual([{ m1: ['102'] }, {}]);
  });

  it('leaves the key on the panel, saying why, when it cannot be deleted there', () => {
    const accounts: AccountSpec[] = [{ id: '106', groups: ['11'], at: ['p', 'pg1'], models: ['m1'], source: 'created', madeHere: true }, { id: '102', groups: ['11'], at: ['q', 'qg'] }];
    const failing = sane(plan({ ...world({ accounts, providers: [{ ...PROVIDERS[0]!, signInFailing: true }, ...PROVIDERS.slice(1)] }), made: [madeHere('106')] }, off));
    expect(kinds(failing)).toEqual(['own.setGroupRouting', 'own.setSchedulable:false', 'own.deleteAccount']);
    expect(failing.warnings).toContain('The key kr-claude-abc stays on Pine’s panel (Pine’s sign-in is failing): delete it there once a106 is gone.');
    const platformOff = plan({ ...world({ accounts }), made: [madeHere('106')], panelPlatforms: ['newapi'] }, off);
    expect(platformOff.warnings.join(' ')).toMatch(/kr-claude-abc stays on Pine’s panel \(changes on Sub2API panels are not switched on on this server\)/);
    const trial = plan({ ...world({ accounts, groups: [CLAUDE], allow: AllowList.parse(['group:11', 'account:106']) }), made: [madeHere('106')] }, off);
    expect(trial.blocked).toBeNull();
    expect(trial.warnings.join(' ')).toMatch(/\(trial mode leaves this provider out\)/);
  });

  it('deletes paused accounts you pick, with their keys made here, and refuses one that is not paused', () => {
    const context = { ...world({
      groups: [{ ...CLAUDE, routing: { m1: ['301', '101'] }, enabled: true }, OTHER],
      accounts: [
        { id: '301', groups: ['11'], at: ['p', 'pg1'], models: ['m1'], schedulable: false, source: 'created', madeHere: true },
        { id: '302', groups: ['12'], at: ['q', 'qg'], models: ['m1'], schedulable: false },
        { id: '101', groups: ['11'], at: ['p', 'pg1'] },
      ],
    }), made: [madeHere('301')] };
    const built = sane(plan(context, { kind: 'remove_accounts', accountIds: ['301', '302', '301'] }));
    expect(built).toMatchObject({ kind: 'remove_accounts', title: 'Delete 2 paused accounts', detail: 'a301 and a302.', blocked: null, groupIds: ['11', '12'] });
    // Paused already: no pause step, no keepers to read (they serve nothing).
    expect(kinds(built)).toEqual(['own.setGroupRouting', 'own.deleteAccount', 'provider.deleteKey', 'own.deleteAccount']);
    expect(routingOps(built)[0]!.keys).toEqual({ m1: { before: ['301', '101'], after: ['101'] } });
    expect(built.ops.filter(op => op.kind === 'own.deleteAccount').map(op => op.subtractive ?? false)).toEqual([false, false]);
    expect(built.warnings).toContain('a302 was made in Sub2API, not here, so its key stays on the provider’s panel.');
    expect(built.targets).toEqual(expect.arrayContaining(['account:301', 'account:302', 'group:11/model:m1']));

    expect(plan(context, { kind: 'remove_accounts', accountIds: ['101'] }).blocked).toBe('a101 is not paused, so it may still serve customers. Switch its models off first, or pause it in Sub2API.');
    expect(() => plan(context, { kind: 'remove_accounts', accountIds: ['999'] })).toThrow(/no longer exists/);
    expect(() => changeRequestSchema.parse({ kind: 'remove_accounts', accountIds: [] })).toThrow(/Choose at least one account/);
  });

  it('keeps a deleted account out of what an undo puts back, and says the delete stays', () => {
    const context = { ...world({
      groups: [{ ...CLAUDE, routing: { m1: ['106', '102', '103'] }, enabled: true }],
      accounts: [{ id: '106', groups: ['11'], at: ['p', 'pg1'], models: ['m1'], source: 'created', madeHere: true }, { id: '102', groups: ['11'], at: ['q', 'qg'] }, { id: '103', groups: ['11'], at: ['r', 'default'] }],
    }), made: [madeHere('106')] };
    const built = plan(context, { ...off, sources: [on('q', 'qg')] });
    const steps: StepRecord[] = built.ops.map((op, position) => ({ position, op, state: 'done', updatedAt: '2026-12-04T12:00:00.000Z' }));
    const { ops, skipped } = inverseOps(steps);
    // r's account goes back in the rule; 106 does not, and its pause is not reversed.
    expect(ops).toEqual([expect.objectContaining({ kind: 'own.setGroupRouting', keys: { m1: { before: ['102'], after: ['102', '103'] } } })]);
    expect(skipped.map(item => item.reason)).toEqual(['The key kr-claude-abc on Pine was deleted, and a delete cannot be undone.', 'a106 was deleted, and a delete cannot be undone.']);
    // Nothing else in the rule: nothing to put back once it is left out.
    const alone = plan({ ...context, ...world({ groups: [{ ...CLAUDE, routing: { m1: ['106', '102'] }, enabled: true }], accounts: [{ id: '106', groups: ['11'], at: ['p', 'pg1'], models: ['m1'] }, { id: '102', groups: ['11'], at: ['q', 'qg'] }] }), made: [] }, off);
    expect(inverseOps(alone.ops.map((op, position) => ({ position, op, state: 'done', updatedAt: '' }))).ops).toEqual([]);
  });
});
