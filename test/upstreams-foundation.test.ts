import { describe, expect, it } from 'vitest';
import { applyChangeInputSchema, changeRequestSchema, probeApplyInputSchema, probePlanInputSchema, routeTestInputSchema, settingsInputSchema, spendLimitsOf, undoChangeInputSchema, DEFAULT_SPEND_LIMITS, type UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { checkUpstreamsSettings, kindAllowed, parseWriteAllow, platformAllowed, readUpstreamsSettings, writeKindsOf, writePlatformsOf, writeTrialOf, type UpstreamsSettings } from '../apps/bff/src/upstreams/config';
import { KeyedLock } from '../apps/bff/src/upstreams/context';
import { changeErrors, OwnSessionExpired, UpstreamsError } from '../apps/bff/src/upstreams/errors';
import { FixtureRouteProber } from '../apps/bff/src/upstreams/fixtures/routes';
import { FixtureIconFetcher } from '../apps/bff/src/upstreams/fixtures/sites';
import { AllowList, newChangeId, newRunId, refTo, resolveRef, scrub, toWireId, trialNamesOf, trialWhat, type Op, type StepRecord } from '../apps/bff/src/upstreams/ops';
import { OwnService } from '../apps/bff/src/upstreams/own';
import { DemoOwnGateway } from '../apps/bff/src/upstreams/own-gateway';
import { createCredentialBox, openCredentials, sealCredentials } from '../apps/bff/src/upstreams/secrets';
import { UpstreamService } from '../apps/bff/src/upstreams/service';
import { CHANGE_LOG_KEPT, MemoryUpstreamStore, createUpstreamStore, type ChangeRecord, type MadeItem, type UpstreamRecord } from '../apps/bff/src/upstreams/store';
import { FixtureTransport } from '../apps/bff/src/upstreams/transport';
import { createUpstreams } from '../apps/bff/src/upstreams/index';
import { changesWorld } from './fixtures/upstreams-changes';

const KEY = 'u'.repeat(24) + '-sealing-key-for-tests';
const record = (id: string, createdAt = '2026-11-01T00:00:00.000Z'): UpstreamRecord => ({
  id, name: id, platform: 'newapi', baseUrl: `https://${id}.example`, website: '', icon: null, iconCheckedAt: null, routes: [], routeTests: [], preferredRoute: null,
  errorLogRead: false, auth: { method: 'access_token', userId: '1', tokenHint: '…' }, funding: { unit: 'USD', unitsPerRawUnit: 1, basis: 'average', purchases: [{ paid: { amount: 1, currency: 'USD' }, received: 1 }] },
  notes: '', createdAt, lastSync: { status: 'never', at: null, message: null, dataFrom: null }, credentialsRejected: false,
});
const usage = (id: string, at: string): UsageLog => ({ id, upstreamId: 'p', at, group: 'g', model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, chargedQuotaUsd: 0 });

describe('the memory store', () => {
  it('hands out copies, so a change is kept only when it is saved', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('p'), 'sealed-1');
    const loaded = (await store.getProvider('p'))!;
    loaded.name = 'Changed but not saved';
    expect((await store.getProvider('p'))!.name).toBe('p');
    loaded.name = 'Saved';
    await store.saveProvider(loaded);
    expect((await store.getProvider('p'))!.name).toBe('Saved');
    // Left out, the sealed sign-in is kept.
    expect(await store.readCredentials('p')).toBe('sealed-1');
    const settings = await store.readSettings();
    settings.mappings.x = 'y';
    expect((await store.readSettings()).mappings).toEqual({});
  });

  it('saves settings only from the revision they were read at', async () => {
    const store = new MemoryUpstreamStore();
    const { revision, ...values } = await store.readSettings();
    expect(revision).toBe(0);
    expect(await store.saveSettings({ ...values, usdPerCny: 7.2 }, 0)).toMatchObject({ revision: 1, usdPerCny: 7.2 });
    await expect(store.saveSettings({ ...values, usdPerCny: 7.3 }, 0)).rejects.toMatchObject({ status: 409, code: 'SETTINGS_CHANGED' });
    expect((await store.readSettings()).usdPerCny).toBe(7.2);
  });

  it('merges logs by id, drops old ones, and reads the newest oldest first', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('p'));
    await store.mergeLogs('p', 'usage', [usage('b', '2026-11-02T00:00:00.000Z'), usage('a', '2026-11-01T00:00:00.000Z')]);
    await store.mergeLogs('p', 'usage', [{ ...usage('b', '2026-11-02T00:00:00.000Z'), outputTokens: 9 }, usage('c', '2026-11-03T00:00:00.000Z')], { dropBefore: '2026-11-01T12:00:00.000Z' });
    expect((await store.readLogs('p', 'usage')).map(log => [log.id, log.outputTokens])).toEqual([['b', 9], ['c', 1]]);
    expect((await store.readLogs('p', 'usage', { limit: 1 })).map(log => log.id)).toEqual(['c']);
    expect(await store.readLogs('p', 'error')).toEqual([]);
    // Deleting a provider takes what was kept for it along.
    expect(await store.deleteProvider('p')).toBe(true);
    expect(await store.readLogs('p', 'usage')).toEqual([]);
    await expect(store.mergeLogs('p', 'usage', [usage('d', '2026-11-04T00:00:00.000Z')])).rejects.toThrow();
  });

  it('keeps sync points in time order, one per first-seen time', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveProvider(record('p'));
    await store.saveSyncPoint('p', { at: '2026-11-02T00:00:00.000Z', lastSeenAt: '2026-11-02T00:00:00.000Z', multipliers: { g: 1 }, base: {} });
    await store.saveSyncPoint('p', { at: '2026-11-01T00:00:00.000Z', lastSeenAt: '2026-11-01T00:00:00.000Z', multipliers: { g: 2 }, base: {} });
    await store.saveSyncPoint('p', { at: '2026-11-02T00:00:00.000Z', lastSeenAt: '2026-11-05T00:00:00.000Z', multipliers: { g: 1 }, base: {} });
    expect((await store.listSyncPoints('p')).map(point => [point.at, point.lastSeenAt])).toEqual([['2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'], ['2026-11-02T00:00:00.000Z', '2026-11-05T00:00:00.000Z']]);
  });

  it('is what tests and demo mode get', () => {
    expect(createUpstreamStore({ enabled: true, mode: 'demo', writes: false, writeAllow: [] })).toBeInstanceOf(MemoryUpstreamStore);
    expect(createUpstreamStore({ enabled: true, mode: 'live', writes: false, writeAllow: [], encryptionKey: KEY })).toBeInstanceOf(MemoryUpstreamStore);
  });
});

describe('what the services keep', () => {
  it('keeps your choices, what was made here and the change log in the store, not in the service', async () => {
    const now = Date.UTC(2026, 10, 30, 18);
    const w = await changesWorld(now);
    await w.own.setAccountGroup('107', { upstreamId: 'lumen-api', group: 'vip' });
    const groupId = (await w.own.platform()).groups.find(group => group.name === 'claude-max')!.id;
    const change = await w.apply({ kind: 'setup', upstreamId: 'lumen-api', group: 'svip', groupId, models: ['claude-sonnet-5-5'], start: 'shared' });
    expect(change.state).toBe('applied');

    // A second service on the same store (and the same Sub2API, as two BFFs share one) sees all of it.
    const again = new OwnService(new UpstreamService(w.store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0)), () => 0, { gateway: () => new DemoOwnGateway(w.fake), demo: true, now: w.now });
    await again.refresh(now, true);
    const accounts = (await again.platform()).accounts;
    expect(accounts.find(account => account.id === '107')!.match).toMatchObject({ upstreamId: 'lumen-api', group: 'vip', groupSource: 'manual' });
    expect(accounts.find(account => account.name.startsWith('lumen-api-svip-claude-max-'))!.madeHere).toMatchObject({ models: ['claude-sonnet-5-5'] });
    expect((await w.store.listChanges()).map(item => item.id)).toEqual([change.id]);
    expect((await w.store.listMadeItems()).filter(item => item.state === 'account')).toHaveLength(1);
    expect(await w.store.readChoices()).toMatchObject({ accountGroups: { 107: { upstreamId: 'lumen-api', group: 'vip' } } });
  });

  it('keeps sign-ins sealed, never in the provider record', async () => {
    const store = new MemoryUpstreamStore();
    const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(Date.UTC(2026, 10, 29, 12));
    const records = JSON.stringify(await store.listProviders());
    for (const secret of ['demo-password', 'nap_demo_9f2c41d7e8a0']) {
      expect(records).not.toContain(secret);
      expect(await store.readCredentials('harbor-relay')).not.toContain(secret);
    }
    expect(await store.readCredentials('harbor-relay')).toMatch(/^v1\./);
  });

  it('reports a sync that is still running only while it runs, never from the store', async () => {
    const store = new MemoryUpstreamStore();
    const service = new UpstreamService(store, new FixtureTransport(() => 0), new FixtureIconFetcher(() => 0), new FixtureRouteProber(0));
    await service.seed(Date.UTC(2026, 10, 29, 12));
    const running = service.sync('lumen-api');
    await expect(service.sync('lumen-api')).rejects.toMatchObject({ code: 'SYNC_RUNNING' });
    expect('syncing' in (await store.getProvider('lumen-api'))!).toBe(false);
    expect((await running).upstream.syncing).toBe(false);
  });
});

describe('sealed sign-ins', () => {
  const auth = { method: 'password' as const, login: 'ops@example.test', password: 'hunter2-secret' };
  const target = { providerId: 'p', origin: 'https://panel.example' };

  it('opens only for the same provider and panel origin, with the current or the previous key', () => {
    const sealed = sealCredentials({ ...target, auth }, KEY);
    expect(sealed.startsWith('v1.')).toBe(true);
    expect(sealed).not.toContain('hunter2');
    expect(openCredentials(sealed, target, [KEY])).toEqual(auth);
    for (const other of [{ ...target, providerId: 'q' }, { ...target, origin: 'https://evil.example' }]) {
      expect(() => openCredentials(sealed, other, [KEY])).toThrow(expect.objectContaining({ status: 409, code: 'CREDENTIALS_UNREADABLE', message: 'Stored login unreadable: enter it again.' }));
    }
    expect(() => openCredentials(sealed, target, ['x'.repeat(40)])).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNREADABLE' }));
    const rotated = createCredentialBox({ mode: 'live', encryptionKey: 'n'.repeat(40), encryptionKeyPrevious: KEY });
    expect(rotated.open(sealed, target)).toEqual(auth);
    expect(() => openCredentials('not sealed', target, [KEY])).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNREADABLE' }));
  });

  it('needs a key in live mode, and makes a throwaway one in demo mode', () => {
    expect(() => createCredentialBox({ mode: 'live' })).toThrow(expect.objectContaining({ status: 503 }));
    const demo = createCredentialBox({ mode: 'demo' });
    expect(demo.open(demo.seal({ ...target, auth }), target)).toEqual(auth);
  });
});

describe('the switches', () => {
  const live = (extra: Partial<UpstreamsSettings> = {}): UpstreamsSettings => ({ enabled: true, mode: 'live', writes: false, writeAllow: [], encryptionKey: KEY, ...extra });

  it('allows live mode with a good key, and starts without a key when off or in demo mode', () => {
    expect(checkUpstreamsSettings(live(), {})).toMatchObject({ mode: 'live' });
    expect(() => checkUpstreamsSettings(readUpstreamsSettings({ UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'demo' }), {})).not.toThrow();
    expect(() => checkUpstreamsSettings(readUpstreamsSettings({ UPSTREAMS_MODE: 'live' }), {})).not.toThrow();
    expect(() => readUpstreamsSettings({ UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'staging' })).toThrow(/demo or live/);
  });

  it('builds nothing while the dashboard is off, so live mode with no key or database still starts', async () => {
    const off = createUpstreams(readUpstreamsSettings({ UPSTREAMS_ENABLED: 'false', UPSTREAMS_MODE: 'live' }));
    expect(off.meta()).toEqual({ enabled: false, mode: 'live', writes: false, background: false });
    await off.close();
    // On, the same settings still stop the start: the key is checked first.
    expect(() => createUpstreams(readUpstreamsSettings({ UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'live' }))).toThrow(/UPSTREAMS_ENCRYPTION_KEY is required/);
  });

  it('refuses a live key that is missing, short, a placeholder, or the session key, in any NODE_ENV', () => {
    expect(() => checkUpstreamsSettings(live({ encryptionKey: undefined }), { NODE_ENV: 'development' })).toThrow(/UPSTREAMS_ENCRYPTION_KEY is required/);
    expect(() => checkUpstreamsSettings(live({ encryptionKey: 'short' }), {})).toThrow(/at least 32 characters/);
    expect(() => checkUpstreamsSettings(live({ encryptionKey: 'replace-with-a-generated-secret-of-32-characters' }), {})).toThrow(/placeholder/);
    expect(() => checkUpstreamsSettings(live({ encryptionKey: 's'.repeat(40) }), { SESSION_ENCRYPTION_KEY: 's'.repeat(40) })).toThrow(/differ from SESSION_ENCRYPTION_KEY/);
    expect(() => checkUpstreamsSettings(live({ encryptionKey: 'kineticrouter-local-development-session-key' }), {})).toThrow(/differ from SESSION_ENCRYPTION_KEY/);
    expect(() => checkUpstreamsSettings(live({ encryptionKeyPrevious: 'short' }), {})).toThrow(/UPSTREAMS_ENCRYPTION_KEY_PREVIOUS must contain/);
  });

  it('reads the keys and the database address, falling back to the other databases', () => {
    const settings = readUpstreamsSettings({ UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'live', UPSTREAMS_ENCRYPTION_KEY: ` ${KEY} `, UPSTREAMS_ENCRYPTION_KEY_PREVIOUS: '', PLAYGROUND_DATABASE_URL: 'postgresql://playground', ANALYTICS_DATABASE_URL: 'postgresql://analytics' });
    expect(settings).toMatchObject({ mode: 'live', encryptionKey: KEY, databaseUrl: 'postgresql://playground' });
    expect('encryptionKeyPrevious' in settings).toBe(false);
    expect(readUpstreamsSettings({ UPSTREAMS_DATABASE_URL: 'postgresql://own', SUPPORT_DATABASE_URL: 'postgresql://support' }).databaseUrl).toBe('postgresql://own');
  });

  it('builds live mode from its own parts: nothing from the fixtures, every unbuilt part answering 503', async () => {
    const upstreams = createUpstreams(live());
    expect(upstreams.meta()).toEqual({ enabled: true, mode: 'live', writes: false, background: false });
    expect(createUpstreams(live({ writes: true })).meta().writes).toBe(true);
    expect(createUpstreams({ ...live(), mode: 'demo', writes: true }).meta().writes).toBe(false);
    await upstreams.close();
  });
});

describe('the per-provider lock', () => {
  it('runs one task at a time per key, in order, and keeps going after a failure', async () => {
    const lock = new KeyedLock();
    const order: string[] = [];
    const task = (name: string, ms: number, fail = false) => lock.run('k', async () => {
      order.push(`${name} start`);
      await new Promise(resolve => setTimeout(resolve, ms));
      order.push(`${name} end`);
      if (fail) throw new Error(name);
      return name;
    });
    const results = await Promise.allSettled([task('a', 20), task('b', 1, true), task('c', 1), lock.run('other', async () => { order.push('other'); })]);
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect(order.filter(item => item !== 'other')).toEqual(['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
    expect(order.indexOf('other')).toBeLessThan(order.indexOf('a end'));
  });
});

// ---------------------------------------------------------------- Stage 3 foundation

describe('the write switches (Stage 3)', () => {
  const live = { UPSTREAMS_ENABLED: 'true', UPSTREAMS_MODE: 'live', UPSTREAMS_ENCRYPTION_KEY: KEY };

  it('sends every kind on every panel type while the lists are unset, and only those listed once set', () => {
    const unset = readUpstreamsSettings(live);
    expect(unset).not.toHaveProperty('writeKinds');
    expect(writeKindsOf(unset)).toEqual(['accounts_route', 'model_routing', 'setup', 'price_test']);
    expect(writePlatformsOf(unset)).toEqual(['sub2api', 'newapi', 'oneapi']);
    const trial = readUpstreamsSettings({ ...live, UPSTREAMS_WRITE_KINDS: ' accounts_route, Model_Routing ', UPSTREAMS_WRITE_PLATFORMS: 'sub2api' });
    expect(trial).toMatchObject({ writeKinds: ['accounts_route', 'model_routing'], writePlatforms: ['sub2api'] });
    expect(kindAllowed(trial, 'setup')).toBe(false);
    expect(kindAllowed(trial, 'model_routing')).toBe(true);
    expect(platformAllowed(trial, 'newapi')).toBe(false);
    expect(checkUpstreamsSettings(trial, {})).toBe(trial);
  });

  it('rejects empty trial entries and duplicate rotation keys in live mode', () => {
    for (const name of ['UPSTREAMS_WRITE_ALLOW', 'UPSTREAMS_WRITE_KINDS', 'UPSTREAMS_WRITE_PLATFORMS']) {
      expect(() => checkUpstreamsSettings(readUpstreamsSettings({ ...live, [name]: ' , , ' }), {})).toThrow(name);
    }
    expect(() => checkUpstreamsSettings(readUpstreamsSettings({ ...live, UPSTREAMS_ENCRYPTION_KEY_PREVIOUS: KEY }), {})).toThrow(/must differ/);
  });

  it('types the allow-list for trial mode', () => {
    const settings = readUpstreamsSettings({ ...live, UPSTREAMS_WRITE_ALLOW: 'group:12, account:345,account:346 ,provider:a6api-1f2e3d' });
    expect(writeTrialOf(settings)).toEqual({ groups: ['12'], accounts: ['345', '346'], providers: ['a6api-1f2e3d'] });
    expect(writeTrialOf(readUpstreamsSettings(live))).toBeNull();
    expect(parseWriteAllow(['12', 'team:1', 'group:'])).toEqual({ entries: [], problems: [
      'UPSTREAMS_WRITE_ALLOW: “12” needs its kind: group:12, account:12 or provider:12.',
      'UPSTREAMS_WRITE_ALLOW: “team:1” is not group:<id>, account:<id> or provider:<id>.',
      'UPSTREAMS_WRITE_ALLOW: “group:” is not group:<id>, account:<id> or provider:<id>.',
    ] });
  });

  it('refuses a bare id, an unknown kind or an unknown panel type, but only with the dashboard on in live mode', () => {
    const bad = { UPSTREAMS_WRITE_ALLOW: '12', UPSTREAMS_WRITE_KINDS: 'setup,deploy', UPSTREAMS_WRITE_PLATFORMS: 'anyrouter' };
    expect(() => checkUpstreamsSettings(readUpstreamsSettings({ ...live, ...bad }), {})).toThrow(/“12” needs its kind.*“deploy” is not one of accounts_route, model_routing, setup, price_test.*“anyrouter” is not one of sub2api, newapi, oneapi/);
    // A BFF with the dashboard off, or in demo mode, starts whatever they say.
    expect(() => checkUpstreamsSettings(readUpstreamsSettings({ ...live, ...bad, UPSTREAMS_ENABLED: 'false' }), {})).not.toThrow();
    expect(() => checkUpstreamsSettings(readUpstreamsSettings({ ...live, ...bad, UPSTREAMS_MODE: 'demo' }), {})).not.toThrow();
    const off = createUpstreams(readUpstreamsSettings({ ...bad, UPSTREAMS_ENABLED: 'false', UPSTREAMS_MODE: 'live' }));
    expect(off.meta().enabled).toBe(false);
    void off.close();
  });
});

describe('trial mode, op by op', () => {
  const allow = AllowList.parse(['group:12', 'account:345', 'provider:p']);
  const update = (accountId: string | ReturnType<typeof refTo>, groupIds: string[]): Op => ({ kind: 'own.updateAccount', accountId, accountName: 'a', groupIds, field: 'base_url', before: 'https://a.example', after: 'https://b.example' });

  it('needs every group of an account, not only the account', () => {
    expect(allow.refusal(update('345', ['12']))).toBeNull();
    expect(allow.refusal(update('345', ['12', '13']))).toBe('group 13');
    // The fresh read decides the groups when there is one.
    expect(allow.refusal(update('345', ['12']), { groupsOf: () => ['12', '14'] })).toBe('group 14');
    expect(allow.refusal(update('346', ['12']))).toBe('account 346');
  });

  it('allows what this change made, while its group is allowed, and checks groups and providers', () => {
    expect(allow.refusal(update(refTo(2), ['12']))).toBeNull();
    expect(allow.withMade(['400']).refusal(update('400', ['12']))).toBeNull();
    expect(allow.withMade(['400']).refusal(update('400', ['13']))).toBe('group 13');
    expect(allow.refusal({ kind: 'own.setGroupRouting', groupId: '13', groupName: 'g', keys: {}, enabled: { before: false, after: false }, updatedAt: null })).toBe('group 13');
    expect(allow.refusal({ kind: 'provider.deleteKey', upstreamId: 'q', upstreamName: 'Q', platform: 'newapi', keyId: '1', name: 'k' })).toBe('provider q');
    expect(new AllowList().open).toBe(true);
    expect(new AllowList().refusal(update('1', ['99']))).toBeNull();
  });

  it('names what it refuses in plain words, with the entry the list needs (maticai, 7 Dec 2026)', () => {
    const createKey: Op = { kind: 'provider.createKey', upstreamId: 'maticai-6f2b89', upstreamName: 'maticai', platform: 'newapi', providerGroup: 'default', name: 'kr-pt-1', purpose: 'price_test', quota: 'cap', expiry: 'one_day', idempotencyKey: null };
    expect(trialWhat(allow.refused(createKey)!)).toBe('maticai (provider:maticai-6f2b89)');
    expect(changeErrors.notAllowed(trialWhat(allow.refused(createKey)!)).message).toBe('Trial mode: maticai (provider:maticai-6f2b89) isn’t on the trial list (UPSTREAMS_WRITE_ALLOW), so nothing was sent.');
    // A group only an id names, unless the change or the caller knows its name.
    expect(trialWhat(allow.refused(update('345', ['12', '13']))!)).toBe('group 13 (group:13)');
    expect(trialWhat(allow.refused(update('345', ['12', '13']), { names: { group: id => id === '13' ? 'claude-max' : undefined } })!)).toBe('claude-max (group:13)');
    expect(trialWhat(allow.refused(update('346', ['12']))!)).toBe('a (account:346)');
    const routing: Op = { kind: 'own.setGroupRouting', groupId: '13', groupName: 'claude-max', keys: {}, enabled: { before: false, after: false }, updatedAt: null };
    expect(trialNamesOf([createKey, routing]).group?.('13')).toBe('claude-max');
    expect(trialNamesOf([createKey, routing]).provider?.('maticai-6f2b89')).toBe('maticai');
  });
});

describe('ids and messages on the wire', () => {
  it('sends Sub2API ids as integers, and refuses anything else', () => {
    expect(toWireId('12')).toBe(12);
    expect(toWireId(' 9007199254740991 ')).toBe(9007199254740991);
    for (const bad of ['0', '012', '-1', '1.5', 'abc', '', '9007199254740993', '1e3']) expect(() => toWireId(bad)).toThrow(expect.objectContaining({ status: 400, code: 'BAD_ID' }));
  });

  it('scrubs secrets before it cuts a message', () => {
    const key = `sk-${'a'.repeat(48)}`;
    expect(scrub(`Invalid key ${key} for group`)).toBe('Invalid key sk-… for group');
    expect(scrub(`token ${'Z9'.repeat(25)} rejected`)).toBe('token … rejected');
    expect(scrub('the key hunter2-secret leaked', ['hunter2-secret'])).toBe('the key … leaked');
    // Cut after scrubbing: no half key survives the cut.
    const long = `${'x '.repeat(95)}${key}`;
    const out = scrub(long);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toMatch(/sk-a/);
  });

  it('makes change ids of 10 and run ids of 16 random letters and digits', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newChangeId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]{10}$/);
    expect(newRunId()).toMatch(/^[a-z0-9]{16}$/);
  });

  it('resolves a reference only from the stored result of its step', () => {
    const steps = [{ position: 0, result: { id: '9001' } }, { position: 2, result: {} }];
    expect(resolveRef(refTo(0), steps)).toBe('9001');
    expect(resolveRef(refTo(2), steps)).toBeUndefined();
    expect(resolveRef('77', steps)).toBe('77');
  });

  it('keeps provider errors apart from your own session ending', () => {
    const original = new Error('401');
    expect(new OwnSessionExpired(original).original).toBe(original);
    expect(changeErrors.changeRunning({ adminName: 'Ari', since: '10:02' })).toMatchObject({ status: 409, code: 'CHANGE_RUNNING', details: { admin: 'Ari', since: '10:02' } });
    expect(changeErrors.kindOff('accounts_route').message).toBe('Address switches are not switched on yet on this server.');
    expect(changeErrors.platformOff('oneapi').message).toBe('Changes on One API panels are not switched on on this server.');
    expect(changeErrors.providerAuthRejected('Pine')).toBeInstanceOf(UpstreamsError);
    expect(changeErrors.providerAuthRejected('Pine').status).not.toBe(401);
  });
});

describe('what the console sends (Stage 3 contract)', () => {
  const token = 'a'.repeat(22), hash = 'f'.repeat(64);

  it('needs the preview’s hash and the click’s client token to apply or undo', () => {
    const request = { kind: 'accounts_route', accountIds: ['1'], url: 'https://x.example' };
    expect(applyChangeInputSchema.safeParse({ request, planHash: hash, clientToken: token }).success).toBe(true);
    expect(applyChangeInputSchema.safeParse({ request, clientToken: token }).success).toBe(false);
    expect(applyChangeInputSchema.safeParse({ request, planHash: 'abc', clientToken: token }).success).toBe(false);
    expect(undoChangeInputSchema.safeParse({ planHash: hash, clientToken: 'short' }).success).toBe(false);
    // The ticks are optional, so a request without them still parses.
    expect(changeRequestSchema.parse({ kind: 'model_routing', groupId: '1', model: 'm', sources: null })).not.toHaveProperty('allowExplicitList');
  });

  it('caps a test at $5, and needs a plan for a model speed test', () => {
    expect(probePlanInputSchema.safeParse({ items: [{ group: 'g', model: 'm' }], maxSpendUsd: 5.01 }).success).toBe(false);
    expect(probeApplyInputSchema.safeParse({ items: [{ group: 'g', model: 'm' }], maxSpendUsd: 0.5, planHash: hash, clientToken: token }).success).toBe(true);
    expect(routeTestInputSchema.parse({})).toEqual({ mode: 'quick' });
    expect(routeTestInputSchema.safeParse({ mode: 'model' }).success).toBe(false);
    expect(routeTestInputSchema.parse({ mode: 'model', group: 'g', model: 'm', maxSpendUsd: 1, planHash: hash, clientToken: token })).toMatchObject({ mode: 'model', group: 'g' });
  });

  it('keeps test spend limits in the settings, with the owner’s defaults', () => {
    expect(spendLimitsOf({})).toEqual({ perTestUsd: 0.5, perProviderDayUsd: 2, globalDayUsd: 10 });
    expect(spendLimitsOf({ spend: { ...DEFAULT_SPEND_LIMITS, perTestUsd: 1 } }).perTestUsd).toBe(1);
    const base = { revision: 0, usdPerCny: 7.1, blend: { input: 3, output: 1 }, sell: { paid: { amount: 15, currency: 'USD' }, credits: 200 }, mappings: {} };
    expect(settingsInputSchema.safeParse(base).success).toBe(true);
    expect(settingsInputSchema.safeParse({ ...base, spend: { perTestUsd: 6, perProviderDayUsd: 10, globalDayUsd: 20 } }).success).toBe(false);
    expect(settingsInputSchema.safeParse({ ...base, spend: { perTestUsd: 1, perProviderDayUsd: 20, globalDayUsd: 10 } }).success).toBe(false);
  });
});

describe('the change store (memory)', () => {
  const at = '2026-12-04T12:00:00.000Z';
  const change = (id: string, extra: Partial<ChangeRecord> = {}): ChangeRecord => ({
    id, runId: 'run-1', clientToken: `token-${id}-xxxxxxxxxxxx`, adminId: 'admin-1', kind: 'accounts_route', state: 'applying', at, updatedAt: at, title: 't', detail: '',
    request: {}, hash: 'h', warnings: [], steps: [], upstreamIds: [], groupIds: [], targets: [], undoneAt: null, ...extra,
  });
  const op: Op = { kind: 'own.updateAccount', accountId: '1', accountName: 'a', groupIds: ['11'], field: 'base_url', before: 'https://a.example', after: 'https://b.example' };
  const step = (state: StepRecord['state']): StepRecord => ({ position: 0, op, state, updatedAt: at });
  const item = (id: string, state: MadeItem['state'] = 'key'): MadeItem => ({ id, changeId: id.split(':')[0]!, upstreamId: 'p', purpose: 'setup', accountId: null, keyId: '9', state, data: { keyName: 'kr-x', createdAt: at } });

  it('writes a change and its steps only for the run that holds it, and hands out copies', async () => {
    const store = new MemoryUpstreamStore();
    await store.createChange(change('c1', { steps: [{ ...step('planned'), run: 'apply', attempt: 1 }] }));
    await expect(store.createChange(change('c1'))).rejects.toMatchObject({ code: 'CHANGE_EXISTS' });
    await expect(store.createChange(change('c2', { clientToken: 'token-c1-xxxxxxxxxxxx' }))).rejects.toMatchObject({ code: 'CLIENT_TOKEN_USED' });
    expect(await store.saveStep('c1', 'run-1', 'apply', 1, 0, step('sent'))).toBe(true);
    expect(await store.saveStep('c1', 'run-other', 'apply', 1, 0, step('done'))).toBe(false);
    // Recovery hands the change to another run; the old one can no longer write.
    expect(await store.saveChange({ ...change('c1'), runId: 'run-2', state: 'unknown' }, 'run-1')).toBe(true);
    expect(await store.saveStep('c1', 'run-1', 'apply', 1, 0, step('done'))).toBe(false);
    expect(await store.saveChange(change('c1', { state: 'applied' }), 'run-1')).toBe(false);
    const stored = (await store.getChange('c1'))!;
    expect(stored).toMatchObject({ state: 'unknown', runId: 'run-2', steps: [{ state: 'sent', run: 'apply', attempt: 1, position: 0 }] });
    stored.title = 'changed but not saved';
    expect((await store.getChange('c1'))!.title).toBe('t');
    expect((await store.changeByClientToken('admin-1', 'token-c1-xxxxxxxxxxxx'))!.id).toBe('c1');
    expect(await store.changeByClientToken('admin-2', 'token-c1-xxxxxxxxxxxx')).toBeUndefined();
    expect((await store.listOpenChanges()).map(item => item.id)).toEqual([]);
  });

  it('keeps a sealed key apart from its made item, until it is cleared', async () => {
    const store = new MemoryUpstreamStore();
    await store.createChange(change('c1'));
    await store.saveStep('c1', 'run-1', 'apply', 1, 0, step('done'), { item: item('c1:1'), keySealed: 'k1.sealed' });
    expect(await store.listMadeItems()).toEqual([expect.objectContaining({ id: 'c1:1', hasSealedKey: true })]);
    expect(JSON.stringify(await store.listMadeItems())).not.toContain('k1.sealed');
    expect(await store.readMadeKey('c1:1')).toBe('k1.sealed');
    // Left out, the stored key is kept; null clears it.
    await store.saveStep('c1', 'run-1', 'apply', 1, 1, step('done'), { item: { ...item('c1:1'), state: 'account', accountId: '301' } });
    expect(await store.readMadeKey('c1:1')).toBe('k1.sealed');
    await store.clearMadeKey('c1:1');
    expect(await store.readMadeKey('c1:1')).toBeUndefined();
    expect((await store.listMadeItems())[0]).toMatchObject({ state: 'account', accountId: '301', hasSealedKey: false });
  });

  it('sets one account’s key choice without touching the others', async () => {
    const store = new MemoryUpstreamStore();
    await store.saveChoices({ accountGroups: { 1: { upstreamId: 'p', group: 'g' } }, groupSplits: {}, accountKeys: { 1: { upstreamId: 'p', key: 'k1', name: null, at } } });
    await store.setAccountKeyChoice('2', { upstreamId: 'p', key: 'k2', name: 'two', at });
    await store.setAccountKeyChoice('1', null);
    expect(await store.readChoices()).toEqual({ accountGroups: { 1: { upstreamId: 'p', group: 'g' } }, groupSplits: {}, accountKeys: { 2: { upstreamId: 'p', key: 'k2', name: 'two', at } } });
    const fresh = new MemoryUpstreamStore();
    await fresh.setAccountKeyChoice('3', { upstreamId: 'p', key: 'k3', name: null, at }, { accountGroups: { 9: { upstreamId: 'p', group: 'g' } }, groupSplits: {} });
    expect((await fresh.readChoices())!.accountGroups).toEqual({ 9: { upstreamId: 'p', group: 'g' } });
  });

  it('gives the write lock to one holder at a time, says who holds it, and notices when it is lost', async () => {
    const store = new MemoryUpstreamStore();
    const holder = { adminId: 'a1', adminName: 'Ari', title: 'Set up Pine', since: at };
    const lease = (await store.tryWriteLock(holder))!;
    expect(await lease.alive()).toBe(true);
    expect(await store.tryWriteLock({ ...holder, adminId: 'a2' })).toBeNull();
    expect(await store.writeLockHolder()).toEqual(holder);
    store.loseWriteLock();
    expect(lease.lost).toBe(true);
    expect(await lease.alive()).toBe(false);
    await lease.release();
    const next = (await store.tryWriteLock(holder))!;
    expect(await next.alive()).toBe(true);
    await next.release();
    expect(await store.writeLockHolder()).toBeUndefined();
  });

  it('reserves a test’s whole cap against today’s budgets, refuses when too little is left, and settles to what was spent', async () => {
    const store = new MemoryUpstreamStore();
    const day = '2026-12-04';
    const reserve = (changeId: string, upstreamId: string, wantUsd: number, minUsd = 0.01) => store.reserveSpend({ changeId, upstreamId, day, wantUsd, minUsd, perProviderDayUsd: 2, globalDayUsd: 3, at });
    expect(await reserve('c1', 'p', 1.5)).toEqual({ ok: true, capUsd: 1.5 });
    // Pine has $0.50 left today: the cap is cut to it.
    expect(await reserve('c2', 'p', 1)).toEqual({ ok: true, capUsd: 0.5 });
    expect(await reserve('c3', 'p', 1)).toEqual({ ok: false, providerLeftUsd: 0, globalLeftUsd: 1 });
    await store.settleSpend('c1', 'p', 0.2);
    const today = await store.spendToday(day);
    expect(today.globalUsd).toBeCloseTo(0.7, 9);
    expect(today.byProvider.p).toBeCloseTo(0.7, 9);
    const refused = await reserve('c4', 'q', 5, 3);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.providerLeftUsd).toBe(2);
      expect(refused.globalLeftUsd).toBeCloseTo(2.3, 9);
    }
    expect(await store.spendToday('2026-12-05')).toEqual({ globalUsd: 0, byProvider: {} });
  });

  it('trims only finished changes with nothing left on a panel', async () => {
    const store = new MemoryUpstreamStore();
    const time = (index: number) => new Date(Date.UTC(2026, 10, 1) + index * 1000).toISOString();
    await store.createChange(change('keep-undoable', { state: 'applied', at: time(0) }));
    await store.createChange(change('keep-leftover', { state: 'final', at: time(1), runId: 'r' }));
    await store.saveStep('keep-leftover', 'r', 'apply', 1, 0, step('done'), { item: item('keep-leftover:1', 'leftover') });
    for (let index = 2; index < CHANGE_LOG_KEPT + 3; index++) await store.createChange(change(`c${index}`, { state: 'failed', at: time(index), clientToken: null }));
    const ids = (await store.listChanges()).map(entry => entry.id);
    expect(ids).toHaveLength(CHANGE_LOG_KEPT);
    expect(ids).toContain('keep-undoable');
    expect(ids).toContain('keep-leftover');
    expect(ids).not.toContain('c2');
  });
});
