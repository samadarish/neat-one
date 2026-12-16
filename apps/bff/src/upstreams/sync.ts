import type { UsageLog } from '@kineticrouter/portal-contract/upstreams';
import { labelLogs, originOf, providerErrorText, type NormalizedSync } from '@kineticrouter/upstream-client';
import { NOT_CONNECTED } from './browser-session.js';
import { adapters } from './connection.js';
import { usdPerRawOf, type UpstreamContext } from './context.js';
import { UpstreamsError } from './errors.js';
import { currentSync, findOldLogs, mergeReadLogs, readSince, recordPriceChanges, recordSyncPoint, retireOldLogs, trimLogs } from './price-history.js';
import { marksAfterSync } from './not-served.js';
import { credentialsUnreadable } from './secrets.js';
import type { ProviderSnapshot, StoredAuth, UpstreamRecord } from './store.js';
import { settlePendingTests } from './test-spend.js';
import { nextTestRowsLook } from './schedule.js';
import { TransportError, type ReadOptions, type UpstreamTransport } from './transport.js';

/** A provider's stored sign-in, opened: what was stored, for the origin it was opened for, and whether it needs sealing with the current key. */
export type Opened = { sealed: string; origin: string; auth: StoredAuth; reseal: boolean };

/** Opens a provider's stored sign-in for its panel's origin (also for a change's panel wire, service.ts). */
export async function openStored(context: UpstreamContext, record: UpstreamRecord): Promise<Opened> {
  const sealed = await context.store.readCredentials(record.id);
  if (!sealed) throw credentialsUnreadable();
  const origin = originOf(record.baseUrl);
  return { sealed, origin, ...context.credentials.openChecked(sealed, { providerId: record.id, origin }) };
}

/**
 * Seals `auth` again for the provider, if its stored sign-in is still the one
 * that was opened, for the same origin. Never overwrites a sign-in saved
 * meanwhile (a new password, or a new panel address).
 */
export async function sealAgain(context: UpstreamContext, id: string, opened: Opened, auth: StoredAuth): Promise<string | undefined> {
  let sealed: string | undefined;
  await context.edit(id, async current => {
    if (await context.store.readCredentials(id) !== opened.sealed || originOf(current.baseUrl) !== opened.origin) return;
    sealed = context.credentials.seal({ providerId: id, origin: opened.origin, auth });
    await context.store.saveProvider(current, sealed);
  });
  return sealed;
}

/** The name of a temporary key a price or speed test makes (ops.ts testKeyNameFor): `kr-pt-<change id>-<n>`. */
export const TEST_KEY_NAME = /^kr-pt-[a-z0-9]{10}-[0-9]+$/;

/**
 * Splits a read's usage logs into the provider's own traffic and the rows of
 * this dashboard's test keys (design 5.4): a row whose key is a test key (a
 * made item of a price or speed test, or named like one) is kept as a test
 * row, never as usage, so it is never offered as an account's key and never
 * counted twice with the rows the test itself read.
 */
export async function splitTestRows(context: Pick<UpstreamContext, 'store'>, id: string, logs: UsageLog[]): Promise<{ usage: UsageLog[]; tests: UsageLog[] }> {
  const ids = new Set<string>(), names = new Set<string>();
  try {
    for (const item of await context.store.listMadeItems()) {
      if (item.upstreamId !== id || item.purpose === 'setup') continue;
      if (item.keyId) ids.add(item.keyId);
      if (item.data.keyName) names.add(item.data.keyName);
    }
  } catch { /* A store without made items yet: the names alone tell them apart. */ }
  const isTest = (log: UsageLog) => Boolean(log.test || (log.key?.id && ids.has(log.key.id)) || (log.key?.name && (names.has(log.key.name) || TEST_KEY_NAME.test(log.key.name))));
  const usage: UsageLog[] = [], tests: UsageLog[] = [];
  for (const log of logs) (isTest(log) ? tests : usage).push(isTest(log) ? { ...log, test: true } : log);
  return { usage, tests };
}

/** Test rows not kept yet: by id, and by what they say (One API rows have no id of their own). */
async function newTestRows(context: Pick<UpstreamContext, 'store'>, id: string, rows: UsageLog[]): Promise<UsageLog[]> {
  if (!rows.length) return rows;
  const kept = await context.store.readLogs(id, 'test', { limit: Number.MAX_SAFE_INTEGER });
  const said = (log: UsageLog) => [log.at, log.model, log.inputTokens, log.outputTokens, log.key?.name ?? ''].join('|');
  const ids = new Set(kept.map(log => log.id)), seen = new Set(kept.map(said));
  return rows.filter(log => !ids.has(log.id) && !seen.has(said(log)));
}

/** The read without its logs: those are kept apart (price-history.ts). */
function withoutLogs(sync: NormalizedSync): NormalizedSync {
  const { logs: _logs, errors: _errors, ...rest } = sync;
  return { ...rest, logs: [] };
}

/**
 * A group whose multiplier only logs show (One API) keeps the last one seen
 * when a read that asked only for newer logs brought none that carries it.
 */
function keepLogGroups(sync: NormalizedSync, previous: NormalizedSync | undefined): NormalizedSync {
  if (!previous) return sync;
  const before = new Map(previous.groups.map(group => [group.name, group]));
  return {
    ...sync,
    groups: sync.groups.map(group => {
      const last = before.get(group.name);
      return group.source === 'usage_logs' && group.multiplier === null && last?.source === 'usage_logs' && last.multiplier !== null ? last : group;
    }),
  };
}

/**
 * Price and speed tests of this provider whose charge was not known yet are
 * settled from the test rows just kept (test-spend.ts). Never fails the sync:
 * the next one tries again.
 */
async function settleTests(context: UpstreamContext, id: string, now: number): Promise<void> {
  try {
    const record = await context.store.getProvider(id);
    const usdPerRaw = record ? usdPerRawOf(record, await context.store.readSnapshot(id), await context.store.readSettings()) : null;
    await settlePendingTests(context.store, id, { now, usdPerRaw });
    // A test waiting for its rows: look again a little later, or stop looking early once none is waiting.
    if (record?.testRowsDue) {
      const waiting = (await context.store.pendingSpend(id, '0000-01-01')).length > 0;
      await context.edit(id, async current => {
        const next = nextTestRowsLook(current.testRowsDue, waiting, now);
        if (next) current.testRowsDue = next; else delete current.testRowsDue;
      });
    }
  } catch { /* Settled at the next sync. */ }
}

/**
 * One sync of one provider: open its sign-in, read its panel through the
 * transport, normalise, and keep what was read (price-history.ts). A failure
 * keeps the last good read and records why. A refused sign-in marks the
 * provider; the transport then signs in with it no more until an
 * administrator acts (http-transport.ts). A sign-in still sealed with the
 * previous key is sealed again with the current one.
 *
 * A sign-in handed over from the browser (`browser_session`) is used through
 * the provider's session handle (browser-session.ts), which renews it and
 * marks the provider `needs_connect` when the panel ends it. A provider that
 * needs Connect is not read at all: the sync records why and stops. One kept
 * in the owner's Chrome is read through it (relay.ts BrowserRelay).
 */
export async function runSync(context: UpstreamContext, transport: UpstreamTransport, id: string, now: number): Promise<void> {
  const started = performance.now();
  const record = await context.store.getProvider(id);
  if (!record) throw new UpstreamsError(404, 'UPSTREAM_NOT_FOUND', 'This provider no longer exists.');
  const adapter = adapters[record.platform];
  const at = new Date(now).toISOString();
  const browser = record.auth.method === 'browser_session';
  if (record.auth.method === 'browser_session' && (record.auth.state !== 'connected' || !await context.store.readCredentials(id))) {
    const message = record.auth.reason ?? NOT_CONNECTED;
    await context.edit(id, async current => {
      const snapshot = await context.store.readSnapshot(id);
      current.lastSync = { status: 'error', at, message, dataFrom: snapshot?.observedAt ?? null, durationMs: Math.round(performance.now() - started) };
    });
    return;
  }
  let opened: Opened | undefined;
  try {
    opened = await openStored(context, record);
    const sign = opened;
    // A sample panel answers in full every time, so a demo read replaces what is kept; a live read asks only for what is newer.
    // New API rows still kept under old ids are read again from the oldest kept one, and cleaned up (price-history.ts retireOldLogs).
    const old = !context.demo && record.platform === 'newapi' ? await findOldLogs(context.store, id) : undefined;
    const options: ReadOptions = context.demo ? {} : old?.options ?? await readSince(context.store, id);
    const full = options.since?.logs === undefined;
    const payloads = await transport.readAll({
      record, auth: sign.auth,
      saveAuth: async renewed => {
        const sealed = await sealAgain(context, id, sign, renewed);
        if (sealed) Object.assign(sign, { sealed, auth: renewed, reseal: false });
      },
      ...(record.auth.method !== 'browser_session' ? {}
        : record.auth.keptIn === 'chrome' ? { relay: context.relay.panel(context, record) } : { session: context.sessions.handle(record) }),
    }, adapter, now, options);
    const normalized = adapter.normalize(payloads, record.id);
    // The dashboard's own test requests are test rows, not the provider's traffic.
    const split = await splitTestRows(context, id, normalized.logs);
    const read: NormalizedSync = { ...normalized, logs: split.usage };
    await context.edit(id, async current => {
      const sync = full ? read : keepLogGroups(read, (await context.store.readSnapshot(id))?.sync);
      const snapshot: ProviderSnapshot = { sync: withoutLogs(sync), observedAt: at };
      await context.store.saveSnapshot(id, snapshot);
      if (old) await retireOldLogs(context.store, id, old, sync);
      if (await mergeReadLogs(context.store, id, sync, now, full)) current.errorLogRead = true;
      await recordSyncPoint(context.store, id, sync, at);
      await recordPriceChanges(context.store, id, (await currentSync(context.store, id, snapshot))!.logs, at);
      await trimLogs(context.store, id);
      const tests = await newTestRows(context, id, split.tests);
      if (tests.length) await context.store.mergeLogs(id, 'test', tests);
      // "Not served there" clears once a request was served for the pair since, or its price list changed (not-served.ts).
      if (current.notServed) current.notServed = marksAfterSync(current.notServed, sync, labelLogs(normalized.logs, sync.groups.map(group => group.name), sync.accountGroup), now);
      current.lastSync = { status: 'ok', at, message: null, dataFrom: at, durationMs: Math.round(performance.now() - started) };
    });
    await settleTests(context, id, now);
  } catch (error) {
    if (error instanceof UpstreamsError && error.code === 'UPSTREAM_NOT_FOUND') throw error;
    const message = error instanceof Error ? providerErrorText(error.message) : 'The sync failed.';
    const refused = error instanceof TransportError && error.code === 'AUTH_REJECTED';
    await context.edit(id, async current => {
      const snapshot = await context.store.readSnapshot(id);
      current.lastSync = { status: 'error', at, message, dataFrom: snapshot?.observedAt ?? null, durationMs: Math.round(performance.now() - started) };
      // Only the sign-in that was refused is marked: one saved while the sync ran keeps its own state.
      // A browser sign-in the panel ended is marked `needs_connect` by its session handle instead.
      if (refused && !browser && opened && await context.store.readCredentials(id) === opened.sealed) current.credentialsRejected = true;
    });
  }
  // A browser sign-in renewed during the read is sealed with the current key already (browser-session.ts).
  if (opened?.reseal) await sealAgain(context, id, opened, opened.auth);
}
