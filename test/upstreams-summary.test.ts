import { describe, expect, it, vi } from 'vitest';
import { buildAttention, overviewDetails, priceSuspects } from '../apps/console/src/providers/lib/attention';
import { overviewErrors, overviewHealth, overviewMargins, overviewOwn, overviewVerdicts, upstreamsSummary } from '../apps/bff/src/upstreams/summary';
import { changesWorld, type ChangesWorld } from './fixtures/upstreams-changes';

/** Each test builds the whole demo world and works every report out; on a busy machine that passes the default 5 s limit, which then fails a test that is only slow. An explicit limit, not a weaker check: what each test asserts is unchanged. */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The section tabs' counts (GET …/summary) and the reports kept per picture
 * (own.ts): the server counts the red Needs attention items by the console's
 * own rules, and one Overview works each report out once.
 */

/** The red items the console's Overview lists, worked out from the same reports. */
async function consoleUrgent(world: ChangesWorld, live: boolean): Promise<string[]> {
  const { own, service, changes } = world;
  const [upstreams, margins, platform, report, priceChanges, health, errors, runway, verdicts, changeLog] = await Promise.all([
    service.list(), own.margins(), own.platform(), own.compare(), own.changes(), own.health('24h'), own.errors('24h'), own.runway(), own.verdicts(), changes.log(),
  ]);
  const details = await Promise.all(priceSuspects(priceChanges, report).map(id => service.detail(id)));
  const full = { upstreams, margins, platform, report, changes: priceChanges, details, health, errors, runway, verdicts, changeLog, live, now: Date.now() };
  const comparison = await own.overviewCompare();
  const compact = { ...full, margins: overviewMargins(margins), platform: overviewOwn(platform), changeLog: await changes.overviewLog(), report: comparison, details: overviewDetails(priceChanges, comparison), health: overviewHealth(health), errors: overviewErrors(errors), verdicts: overviewVerdicts(verdicts) };
  const items = buildAttention(compact);
  expect(items).toEqual(buildAttention(full));
  return items.filter(item => item.tone === 'danger').map(item => item.key).sort();
}

async function serverUrgent(world: ChangesWorld, live: boolean): Promise<string[]> {
  const summary = await upstreamsSummary({ own: world.own, service: world.service, changes: world.changes, live });
  return (summary.urgent ?? []).map(item => item.key).sort();
}

describe('the section tabs’ counts', () => {
  it('count the same items to fix now as the Overview lists, in demo and live mode', async () => {
    const world = await changesWorld();
    // A change that stopped part-way, and a browser sign-in still to connect (listed in live mode only).
    await world.own.seedLog();
    const [seeded] = await world.store.listChanges();
    expect(await world.store.saveChange({ ...seeded!, state: 'stopped' }, seeded!.runId!)).toBe(true);
    await world.service.create({
      name: 'Waiting Panel', platform: 'sub2api', baseUrl: 'https://waiting-panel.example', website: '', routes: [], preferredRoute: null,
      auth: { method: 'browser_session' }, funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 1, currency: 'USD' }, received: 1 }] }, notes: '',
    } as Parameters<typeof world.service.create>[0]);

    for (const live of [false, true]) {
      const expected = await consoleUrgent(world, live);
      expect(await serverUrgent(world, live)).toEqual(expected);
    }
    const live = await serverUrgent(world, true);
    // The sample data has red items of several kinds, so the comparison means something.
    const summary = await upstreamsSummary({ own: world.own, service: world.service, changes: world.changes, live: true });
    expect(new Set(summary.urgent!.map(item => item.kind)).size).toBeGreaterThanOrEqual(3);
    expect(live).toContain(`change-${seeded!.id}`);
    expect(live.some(key => key.startsWith('connect-waiting-panel'))).toBe(true);
    expect(await serverUrgent(world, false)).not.toContain(live.find(key => key.startsWith('connect-')));
    // The other counts are the pages' own.
    const [platform, health, errors, changeLog, list, priceChanges] = await Promise.all([world.own.platform(), world.own.health('24h'), world.own.errors('24h'), world.changes.log(), world.service.list(), world.own.changes()]);
    expect(summary).toMatchObject({
      providers: list.length, priceChanges: priceChanges.length,
      health: { down: health.totals.statuses.down, degraded: health.totals.statuses.degraded },
      urgentErrors: errors.issues.filter(issue => issue.urgent).length,
      own: { groups: platform.groups.length, accounts: platform.accounts.length, needGroup: platform.accounts.filter(account => account.match.upstreamId && !account.match.group).length },
      changeLog: { total: changeLog.length, unfinished: 1 },
    });
  });

  it('still counts providers, price changes and the change log while your Sub2API cannot be read', async () => {
    const world = await changesWorld();
    vi.spyOn(world.own, 'summaryReports').mockResolvedValue(null);
    const summary = await upstreamsSummary({ own: world.own, service: world.service, changes: world.changes, live: true });
    expect(summary).toMatchObject({ providers: (await world.service.list()).length, urgent: null, health: null, urgentErrors: null, own: null, changeLog: { total: 0, unfinished: 0 } });
    expect(summary.priceChanges).toBe((await world.service.changes()).length);
  });
});

describe('reports kept per picture', () => {
  it('works each report out once for reads that come together, and again once anything they come from changes', async () => {
    const world = await changesWorld();
    const { own, service, store } = world;
    const panels = vi.spyOn(service, 'errorPanels');
    const providers = vi.spyOn(service, 'providers');
    const [margins, health, errors, runway, verdicts, compare, changes] = await Promise.all([own.margins(), own.health('24h'), own.errors('24h'), own.runway(), own.verdicts(), own.compare(), own.changes()]);
    expect(providers).toHaveBeenCalledTimes(1);
    // Errors feed runway and verdicts: the providers' error logs are gathered once.
    expect(panels).toHaveBeenCalledTimes(1);
    expect(await own.margins()).toBe(margins);
    expect(await own.health('24h')).toBe(health);
    expect(await own.errors('24h')).toBe(errors);
    expect(await own.runway()).toBe(runway);
    expect(await own.verdicts()).toBe(verdicts);
    expect(await own.compare()).toBe(compare);
    expect(await own.changes()).toBe(changes);
    // A time of the caller's own is worked out for that time.
    expect(await own.health('24h', Date.now() + 1)).not.toBe(health);
    // The providers come as the very same array while none changed, read in one go each time.
    expect(new Set(await Promise.all(providers.mock.results.map(result => result.value))).size).toBe(1);

    // Settings change every price: everything is worked out again.
    const { revision, ...values } = await store.readSettings();
    await store.saveSettings({ ...values, usdPerCny: values.usdPerCny + 0.01 }, revision);
    const after = await own.margins();
    expect(after).not.toBe(margins);
    expect(await own.compare()).not.toBe(compare);
    expect(await own.errors('24h')).not.toBe(errors);
    expect(panels).toHaveBeenCalledTimes(2);

    // A provider's sync, a choice of yours, and a new read of your Sub2API each make a new picture too.
    const synced = await own.margins();
    expect(synced).toBe(after);
    await service.sync((await service.list())[0]!.id);
    const afterSync = await own.margins();
    expect(afterSync).not.toBe(after);
    const group = (await own.platform()).groups[0]!;
    const source = (await service.providers()).find(provider => provider.groups.length)!;
    await own.setRouting(group.id, { sources: [{ upstreamId: source.upstream.id, group: source.groups[0]!.name, share: 100 }] });
    const afterChoice = await own.margins();
    expect(afterChoice).not.toBe(afterSync);
    await own.refresh(world.now(), true);
    expect(await own.margins()).not.toBe(afterChoice);
  });

  it('releases a failed shared read so the next report retries', async () => {
    const { own, store } = await changesWorld();
    const choices = vi.spyOn(store, 'readChoices').mockRejectedValueOnce(new Error('interrupted read'));
    const results = await Promise.allSettled([own.health('24h'), own.margins()]);
    expect(results.map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(choices).toHaveBeenCalledTimes(1);
    expect((await own.health('24h')).window).toBe('24h');
    expect(choices).toHaveBeenCalledTimes(2);
  });

  it('works reports out again for a new time after a few seconds, from the same picture', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const world = await changesWorld();
      const health = await world.own.health('24h');
      vi.setSystemTime(Date.now() + 5_000);
      expect(await world.own.health('24h')).toBe(health);
      vi.setSystemTime(Date.now() + 6_000);
      const later = await world.own.health('24h');
      expect(later).not.toBe(health);
      expect(await world.own.health('24h')).toBe(later);
    } finally { vi.useRealTimers(); }
  });
});
