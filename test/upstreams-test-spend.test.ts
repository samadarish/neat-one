import { describe, expect, it } from 'vitest';
import type { TestSpend } from '@kineticrouter/portal-contract/upstreams';
import { MemoryUpstreamStore, type ChangeRecord, type PendingSpend } from '../apps/bff/src/upstreams/store';
import { NOT_KNOWN_WHY, SETTLE_DAYS, settlePendingTests, testDetail, withCharge } from '../apps/bff/src/upstreams/test-spend';

/**
 * A price test's charge that is still not known after SETTLE_DAYS is closed
 * as "not known: the panel's logs no longer show it": a final state, with
 * only what the panel showed booked and no amount added. The change log, the
 * test's result and the budget all say the same, and the spend row is then
 * pruned with the settled ones. Nothing here reaches a network.
 */

const DAY = 86_400_000;
const now = Date.parse('2026-12-08T12:00:00.000Z');
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A finished test whose charge is not known yet, as changes.ts keeps it, with its spend row settled as pending. */
async function pendingTest(store: MemoryUpstreamStore, id: string, at: number, pending: PendingSpend, knownUsd: number) {
  const iso = new Date(at).toISOString();
  const spend: TestSpend = { state: 'pending', usd: knownUsd, raw: pending.knownRaw, from: knownUsd > 0 ? ['logs'] : [], why: 'A reply did not finish; the charge shows once Harbor Relay’s logs list it.', capUsd: 0.5 };
  const change: ChangeRecord = {
    id, runId: `run-${id}`, clientToken: null, adminId: '1', kind: 'price_test', state: 'final', at: iso, updatedAt: iso, title: 'Price test on Harbor Relay',
    detail: testDetail(1, 0.5, spend), request: {}, hash: 'h', warnings: [], steps: [], upstreamIds: ['harbor-relay'], groupIds: [], targets: [], undoneAt: null,
    testResult: { spentUsd: knownUsd, spentRaw: pending.knownRaw, spend }, pendingSpend: pending,
  };
  await store.createChange(change);
  await store.reserveSpend({ changeId: id, upstreamId: 'harbor-relay', day: dayOf(at), wantUsd: 0.5, minUsd: 0.01, perProviderDayUsd: 2, globalDayUsd: 10, at: iso });
  await store.settleSpend(id, 'harbor-relay', knownUsd, true);
}

const noReply = (id: string, knownRaw = 0): PendingSpend => ({
  upstreamName: 'Harbor Relay', usdPerRaw: 0.5, knownRaw,
  keys: [{ keyId: '701', name: `kr-pt-${id}-1`, billable: 1, noReply: true, capUsd: 0.5 }],
});

describe('a test charge still not known after the settling window', () => {
  it('is closed as not known, keeps only what the panel showed, and stops being looked for', async () => {
    const store = new MemoryUpstreamStore();
    const old = now - (SETTLE_DAYS + 1) * DAY;
    // Nothing shown at all, and part of it shown ($0.002 known before a reply never finished).
    await pendingTest(store, 'oldtest001', old, noReply('oldtest001'), 0);
    await pendingTest(store, 'oldtest002', old, noReply('oldtest002', 0.004), 0.002);
    // Still inside the window: looked for again at the next read, not closed.
    await pendingTest(store, 'newtest001', now - 2 * DAY, noReply('newtest001'), 0);

    expect(await settlePendingTests(store, 'harbor-relay', { now })).toBe(2);

    const none = (await store.getChange('oldtest001'))!;
    expect(none.testResult?.spend).toEqual({ state: 'unknown', usd: 0, raw: 0, from: [], why: NOT_KNOWN_WHY, settledAt: new Date(now).toISOString() });
    expect(none.testResult?.spentUsd).toBe(0);
    expect(none.pendingSpend).toBeUndefined();
    expect(none.detail).toBe('1 model · spend limit $0.50 · charge not known: the panel’s logs no longer show it.');

    const part = (await store.getChange('oldtest002'))!;
    expect(part.testResult?.spend).toMatchObject({ state: 'unknown', usd: 0.002, raw: 0.004, from: ['logs'], why: NOT_KNOWN_WHY });
    expect(part.detail).toBe('1 model · spend limit $0.50 · charge not known: the panel’s logs no longer show it (they showed $0.0020 of it).');
    // The budget books only what was shown, never the $0.50 cap.
    expect((await store.spendToday(dayOf(old))).byProvider['harbor-relay']).toBeCloseTo(0.002, 10);

    // Only the test inside the window is still looked for.
    expect((await store.pendingSpend('harbor-relay', '0000-01-01')).map(row => row.changeId)).toEqual(['newtest001']);
    const fresh = (await store.getChange('newtest001'))!;
    expect(fresh.testResult?.spend).toMatchObject({ state: 'pending' });
    expect(fresh.detail).toBe('1 model · spend limit $0.50 · charge not known yet.');

    // Closed is final: a later read changes nothing, and the clean-up prunes the closed rows like settled ones.
    expect(await settlePendingTests(store, 'harbor-relay', { now: now + DAY })).toBe(0);
    expect((await store.getChange('oldtest001'))!.testResult?.spend).toMatchObject({ state: 'unknown' });
    expect(await store.pruneSpend(dayOf(now - SETTLE_DAYS * DAY))).toBe(2);
  });

  it('closes a row whose change is gone, so its spend row is pruned too', async () => {
    const store = new MemoryUpstreamStore();
    const old = now - (SETTLE_DAYS + 3) * DAY;
    await store.reserveSpend({ changeId: 'gone000001', upstreamId: 'harbor-relay', day: dayOf(old), wantUsd: 0.5, minUsd: 0.01, perProviderDayUsd: 2, globalDayUsd: 10, at: new Date(old).toISOString() });
    await store.settleSpend('gone000001', 'harbor-relay', 0.001, true);
    expect(await settlePendingTests(store, 'harbor-relay', { now })).toBe(1);
    expect(await store.pendingSpend('harbor-relay', '0000-01-01')).toEqual([]);
    expect((await store.spendToday(dayOf(old))).byProvider['harbor-relay']).toBeCloseTo(0.001, 10);
    expect(await store.pruneSpend(dayOf(now))).toBe(1);
  });

  it('never books less than was already shown when it closes (a key counter, or rows no longer kept)', async () => {
    const store = new MemoryUpstreamStore();
    const old = now - (SETTLE_DAYS + 1) * DAY;
    const iso = new Date(old).toISOString();
    // Two tests whose charge showed $0.50 before: one from its key's used counter (2 requests still had no log rows), one from log rows the store no longer keeps.
    for (const [id, from] of [['counter001', 'counter'], ['pruned0001', 'logs']] as const) {
      const spend: TestSpend = { state: 'pending', usd: 0.5, raw: 1, from: [from], why: 'Its log rows had not arrived; the charge shows once Harbor Relay’s logs list them.' };
      await store.createChange({
        id, runId: `run-${id}`, clientToken: null, adminId: '1', kind: 'price_test', state: 'final', at: iso, updatedAt: iso, title: 'Price test on Harbor Relay',
        detail: testDetail(1, 2, spend), request: {}, hash: 'h', warnings: [], steps: [], upstreamIds: ['harbor-relay'], groupIds: [], targets: [], undoneAt: null,
        testResult: { spentUsd: 0.5, spentRaw: 1, spend },
        pendingSpend: { upstreamName: 'Harbor Relay', usdPerRaw: 0.5, knownRaw: 0, keys: [{ keyId: '702', name: `kr-pt-${id}-1`, billable: 2, noReply: false, capUsd: null }] },
      });
      await store.reserveSpend({ changeId: id, upstreamId: 'harbor-relay', day: dayOf(old), wantUsd: 2, minUsd: 0.01, perProviderDayUsd: 5, globalDayUsd: 10, at: iso });
      await store.settleSpend(id, 'harbor-relay', 0.5, true);
    }
    // Inside the window nothing changes: the $0.50 stays booked.
    expect(await settlePendingTests(store, 'harbor-relay', { now: old + DAY })).toBe(0);
    expect((await store.spendToday(dayOf(old))).byProvider['harbor-relay']).toBeCloseTo(1, 10);

    expect(await settlePendingTests(store, 'harbor-relay', { now })).toBe(2);
    for (const [id, from] of [['counter001', 'counter'], ['pruned0001', 'logs']] as const) {
      const closed = (await store.getChange(id))!;
      expect(closed.testResult?.spend).toEqual({ state: 'unknown', usd: 0.5, raw: 1, from: [from], why: NOT_KNOWN_WHY, settledAt: new Date(now).toISOString() });
      expect(closed.testResult?.spentUsd).toBe(0.5);
      expect(closed.detail).toBe('1 model · spend limit $2.00 · charge not known: the panel’s logs no longer show it (they showed $0.50 of it).');
    }
    expect((await store.spendToday(dayOf(old))).byProvider['harbor-relay']).toBeCloseTo(1, 10);
    expect(await store.pendingSpend('harbor-relay', '0000-01-01')).toEqual([]);
  });

  it('says the same in the change log line whichever state came before', () => {
    const line = '1 model · spend limit $0.50 · charge not known yet ($0.0020 so far).';
    expect(withCharge(line, { state: 'unknown', usd: 0 })).toBe('1 model · spend limit $0.50 · charge not known: the panel’s logs no longer show it.');
    expect(withCharge(withCharge(line, { state: 'unknown', usd: 0.002 }), { state: 'known', usd: 0.003 })).toBe('1 model · spend limit $0.50 · charged $0.0030.');
  });
});
