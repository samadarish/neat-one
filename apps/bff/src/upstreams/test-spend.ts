import type { TestSpend, UsageLog } from '@kineticrouter/portal-contract/upstreams';
import type { RunSpend } from './probe-live.js';
import type { ChangeRecord, PendingSpend, SpendRow, UpstreamStore } from './store.js';

/**
 * What a price or speed test was charged, the owner's way (5 Dec 2026): only
 * what the panel shows, never an estimate, a temporary key's spending cap or
 * the run's limit, in the result, the change log or today's test budget.
 *
 * - **When a run finishes** (service.ts finishTests), its charge is its log
 *   rows, else its keys' own used counters when they show the missing
 *   charge (probe-live.ts measuredSpend; a counter lags as the rows do).
 *   When neither shows a request's charge (a reply that never came or whose
 *   row is late, and a counter that shows no more than the rows or could
 *   not be read), the charge is "not known yet": the
 *   budget books only what is known, and the change keeps what to look for
 *   (`PendingSpend`).
 * - **Later**, each sync of the provider keeps the rows of the dashboard's
 *   test keys as test rows (sync.ts splitTestRows), then calls
 *   `settlePendingTests`: a key whose rows now number as many as its
 *   requests that may have been charged is settled to what they charged.
 *   The change's result, its line in the change log and the budget follow.
 *   Rows are told apart by the key's id and its name (`kr-pt-<change id>-<n>`,
 *   unique to the run), as the panel's rows name them.
 * - A run cut off by a restart (its reservation released by the change
 *   service) does not know how many requests it sent: what its keys' rows
 *   show is booked as they arrive, and it stays "not known yet".
 * - A charge still not known after SETTLE_DAYS is closed as "not known: the
 *   panel's logs no longer show it" (a final state, never a guess): the
 *   budget books only what the panel showed (its rows, or a key's used
 *   counter booked earlier: never less than was booked), the change log says so, and its
 *   spend row is no longer pending, so it is pruned with the others.
 */

/** How long a test's charge that is not known yet is looked for in later reads of the panel's logs. */
export const SETTLE_DAYS = 7;
const DAY = 86_400_000;

const round8 = (value: number) => Number(value.toFixed(8));

/** An amount in plain words: "$0", "$0.12", "$0.0031". */
export function moneyText(usd: number): string {
  if (!(usd > 0)) return '$0';
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(Math.min(8, 1 - Math.floor(Math.log10(usd))))}`;
}

/** Why a charge stays not known, once it is no longer looked for. */
export const NOT_KNOWN_WHY = 'Not known: the panel’s logs no longer show it.';

/** Why a charge is not known yet, in one short line. */
export function pendingWhy(upstreamName: string, cause: 'no_reply' | 'rows' | 'restart'): string {
  if (cause === 'restart') return `The server stopped during this test; the charge shows once ${upstreamName}’s logs list it.`;
  if (cause === 'no_reply') return `A reply did not finish; the charge shows once ${upstreamName}’s logs list it.`;
  return `Its log rows had not arrived; the charge shows once ${upstreamName}’s logs list them.`;
}

/** The sum of the spending caps of keys whose charge is not known (a limit on the panel, shown, never counted). */
const capsOf = (keys: Array<{ capUsd: number | null }>) => {
  const caps = keys.map(key => key.capUsd).filter((value): value is number => typeof value === 'number' && value > 0);
  return caps.length ? { capUsd: Number(caps.reduce((sum, value) => sum + value, 0).toFixed(4)) } : {};
};

/** A run's charge as the console shows it (contract TestSpend). */
export function spendView(spend: RunSpend, upstreamName: string): TestSpend {
  if (spend.state === 'known') return { state: 'known', usd: spend.usd, raw: spend.raw, from: spend.from };
  const pending = spend.keys.filter(key => key.state === 'pending');
  return {
    state: 'pending', usd: spend.usd, raw: spend.raw, from: spend.from,
    why: pendingWhy(upstreamName, pending.some(key => key.noReply) ? 'no_reply' : 'rows'), ...capsOf(pending),
  };
}

/** What a later read of the logs looks for, when a run's charge is not known yet. */
export function pendingOf(spend: RunSpend, upstreamName: string, usdPerRaw: number): PendingSpend | undefined {
  if (spend.state !== 'pending') return undefined;
  return {
    upstreamName, usdPerRaw,
    knownRaw: round8(spend.keys.filter(key => key.state === 'known').reduce((sum, key) => sum + key.raw, 0)),
    keys: spend.keys.filter(key => key.state === 'pending').map(key => ({ keyId: key.keyId, name: key.name, billable: key.billable, noReply: key.noReply, capUsd: key.capUsd })),
  };
}

/** A test's charge in the change log's words. */
function chargeText(spend: Pick<TestSpend, 'state' | 'usd'>): string {
  if (spend.state === 'pending') return `charge not known yet${spend.usd > 0 ? ` (${moneyText(spend.usd)} so far)` : ''}`;
  if (spend.state === 'unknown') return `charge not known: the panel’s logs no longer show it${spend.usd > 0 ? ` (they showed ${moneyText(spend.usd)} of it)` : ''}`;
  return `charged ${moneyText(spend.usd)}`;
}

/** The change log's line for a test: how many models, its limit, and what it was charged (or that it is not known). */
export function testDetail(models: number, limitUsd: number, spend?: Pick<TestSpend, 'state' | 'usd'>): string {
  const head = `${models} model${models === 1 ? '' : 's'} · spend limit $${limitUsd.toFixed(2)}`;
  return spend ? `${head} · ${chargeText(spend)}.` : `${head}.`;
}

/** A test's line in the change log with its charge put in again (the part before the charge is kept). */
export function withCharge(detail: string, spend: Pick<TestSpend, 'state' | 'usd'>): string {
  const head = detail.replace(/\.$/, '').replace(/ · (charged |charge not known).*$/, '');
  return `${head} · ${chargeText(spend)}.`;
}

/** A row of the panel's logs is a key's when it names the key's id, or its exact name. */
const rowOf = (log: UsageLog, key: { keyId: string | null; name: string }) => Boolean((key.keyId && log.key?.id === key.keyId) || (key.name && log.key?.name === key.name));

/** What to look for, for a run cut off by a restart: its test keys, as made items name them. How many requests each sent is not known. */
async function restartedPending(store: UpstreamStore, change: ChangeRecord, upstreamName: string): Promise<PendingSpend | undefined> {
  const keys = (await store.listMadeItems()).filter(item => item.changeId === change.id && item.purpose !== 'setup' && item.keyId)
    .map(item => ({ keyId: item.keyId, name: item.data.keyName ?? '', billable: null, noReply: false, capUsd: null }));
  return keys.length ? { upstreamName, usdPerRaw: null, knownRaw: 0, keys } : undefined;
}

/**
 * A test's reservation left by a run that a restart cut off (the change
 * service releases them under the write lock, once no run holds them): it
 * no longer holds the budget; what the panel shows it charged is booked as
 * later reads of its logs find it, and its line in the change log says the
 * charge is not known yet.
 */
export async function releaseReservation(store: UpstreamStore, row: SpendRow): Promise<void> {
  const change = await store.getChange(row.changeId);
  // Its result was kept before the server stopped (the budget was about to be settled): the budget books what it says, and its line is left as it is.
  const kept = change?.testResult?.spend as TestSpend | undefined;
  if (kept && (kept.state === 'known' || change?.pendingSpend)) { await store.settleSpend(row.changeId, row.upstreamId, kept.usd, kept.state === 'pending'); return; }
  const pending = change ? change.pendingSpend ?? await restartedPending(store, change, await nameOf(store, row.upstreamId)) : undefined;
  // No change, or no temporary key made: no request could have been sent, so nothing was charged.
  if (!change || !pending) { await store.settleSpend(row.changeId, row.upstreamId, 0, false); return; }
  if (!change.pendingSpend && change.runId) {
    await store.saveChange({ ...change, detail: withCharge(change.detail, { state: 'pending', usd: 0 }), pendingSpend: pending }, change.runId);
  }
  await store.settleSpend(row.changeId, row.upstreamId, 0, true);
}

/** A provider's name, for the plain words of a pending charge. */
const nameOf = async (store: UpstreamStore, upstreamId: string) => (await store.getProvider(upstreamId).catch(() => undefined))?.name ?? 'the provider';

/**
 * Settles the charges of a provider's tests that were not known yet, from
 * the test rows kept so far (a sync calls it right after keeping the rows it
 * read). `usdPerRaw`: what one raw unit of the panel costs now, for a run cut
 * off by a restart (a finished run keeps the rate it ran at). A charge still
 * not known once it is older than SETTLE_DAYS is closed as not known (the
 * panel's logs no longer show it), with only what its rows showed booked.
 * Returns how many tests it settled, booked more of, or closed.
 */
export async function settlePendingTests(store: UpstreamStore, upstreamId: string, options: { now?: number; usdPerRaw?: number | null } = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const cutoff = new Date(now - SETTLE_DAYS * DAY).toISOString().slice(0, 10);
  // Every pending row, the older ones too: one found in the logs at last is settled, else it is closed.
  const rows = await store.pendingSpend(upstreamId, '0000-01-01');
  if (!rows.length) return 0;
  const first = rows.reduce((day, row) => row.day < day ? row.day : day, rows[0]!.day);
  const logs = await store.readLogs(upstreamId, 'test', { since: `${first}T00:00:00.000Z`, limit: Number.MAX_SAFE_INTEGER });
  const at = new Date(now).toISOString();
  let changed = 0;
  for (const row of rows) {
    const expired = row.day < cutoff;
    const change = await store.getChange(row.changeId);
    // No change kept for it any more: the budget keeps what it booked and stops looking.
    if (!change) {
      if (expired) { await store.settleSpend(row.changeId, row.upstreamId, row.spentUsd ?? 0, false); changed += 1; }
      continue;
    }
    if (!change.runId) continue;
    const upstreamName = change.pendingSpend?.upstreamName ?? await nameOf(store, upstreamId);
    const pending = change.pendingSpend ?? await restartedPending(store, change, upstreamName);
    const usdPerRaw = pending?.usdPerRaw ?? options.usdPerRaw ?? null;
    const before = change.testResult?.spend as TestSpend | undefined;
    if (!pending || usdPerRaw === null) {
      // Nothing to look for, or no rate to read the rows with: closed with what was booked so far.
      if (expired && await closeNotKnown(store, change, row, { usd: round8(Math.max(row.spentUsd ?? 0, before?.usd ?? 0)), raw: before?.raw ?? 0, from: before?.from ?? [], at })) changed += 1;
      continue;
    }
    let settledRaw = 0, soFarRaw = 0;
    const still: PendingSpend['keys'] = [];
    for (const key of pending.keys) {
      const mine = logs.filter(log => rowOf(log, key));
      const raw = mine.reduce((sum, log) => sum + log.chargedQuotaUsd, 0);
      // As many rows as requests that may have been charged: the key's charge is known.
      if (key.billable !== null && key.billable > 0 && mine.length >= key.billable) settledRaw += raw;
      else { still.push(key); soFarRaw += raw; }
    }
    const raw = round8(pending.knownRaw + settledRaw + soFarRaw);
    const usd = round8(raw * usdPerRaw);
    const done = !still.length;
    const from = [...new Set([...before?.from ?? [], 'logs' as const])];
    if (!done && expired) {
      // Never less than was already shown and booked (a key's own used counter, or rows since dropped from the kept logs): closing adds nothing and takes nothing away.
      const keptUsd = Math.max(row.spentUsd ?? 0, before?.usd ?? 0);
      // The logs are named as a source only when their rows showed part of it.
      const shown = usd + 1e-12 >= keptUsd
        ? { usd, raw, from: settledRaw + soFarRaw > 0 ? from : before?.from ?? [] }
        : { usd: round8(keptUsd), raw: round8(Math.max(raw, before?.raw ?? 0)), from: before?.from ?? [] };
      if (await closeNotKnown(store, change, row, { ...shown, at })) changed += 1;
      continue;
    }
    // Nothing new: the next read looks again.
    if (!done && usd <= (row.spentUsd ?? 0) + 1e-12) continue;
    const spend: TestSpend = done
      ? { state: 'known', usd, raw, from, settledAt: at }
      : { state: 'pending', usd, raw, from, why: before?.why ?? pendingWhy(upstreamName, still.some(key => key.noReply) ? 'no_reply' : still.some(key => key.billable === null) ? 'restart' : 'rows'), ...capsOf(still) };
    const { pendingSpend: _pending, ...rest } = change;
    const next: ChangeRecord = {
      ...rest, detail: withCharge(change.detail, spend),
      ...(change.testResult ? { testResult: { ...change.testResult, spentUsd: usd, spentRaw: raw, spend } } : {}),
      ...(done ? {} : { pendingSpend: { ...pending, usdPerRaw, knownRaw: round8(pending.knownRaw + settledRaw), keys: still } }),
    };
    // Only once the change says so is the budget settled: a change another run holds now is settled at the next read.
    if (!await store.saveChange(next, change.runId)) continue;
    await store.settleSpend(row.changeId, row.upstreamId, usd, !done);
    changed += 1;
  }
  return changed;
}

/**
 * Closes a test's charge that was looked for SETTLE_DAYS without showing:
 * "not known", a final state. Only what the panel showed is kept and booked
 * (never less than was booked before); no amount is added. False when
 * another run holds the change (the next read
 * closes it).
 */
async function closeNotKnown(store: UpstreamStore, change: ChangeRecord, row: SpendRow, shown: { usd: number; raw: number; from: TestSpend['from']; at: string }): Promise<boolean> {
  if (!change.runId) return false;
  const spend: TestSpend = { state: 'unknown', usd: shown.usd, raw: shown.raw, from: shown.from, why: NOT_KNOWN_WHY, settledAt: shown.at };
  const { pendingSpend: _pending, ...rest } = change;
  const next: ChangeRecord = {
    ...rest, detail: withCharge(change.detail, spend),
    ...(change.testResult ? { testResult: { ...change.testResult, spentUsd: shown.usd, spentRaw: shown.raw, spend } } : {}),
  };
  if (!await store.saveChange(next, change.runId)) return false;
  await store.settleSpend(row.changeId, row.upstreamId, shown.usd, false);
  return true;
}
