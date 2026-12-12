import { randomBytes } from 'node:crypto';
import { FIND_SPEND_USD, MAX_PROBE_FIND, type DailyFind, type ProbeResult } from '@kineticrouter/portal-contract/upstreams';
import type { ChangeScope, ChangeService } from './changes.js';
import { UpstreamsError } from './errors.js';
import type { OwnWire, PanelWire } from './ops.js';
import type { OwnService } from './own.js';
import type { UpstreamService } from './service.js';

/**
 * The daily model discovery (asked for by the owner on 9 Dec 2026; named so on 9 Dec): once a day,
 * each Sub2API provider's groups that its panel lists no model in are asked
 * which models they serve, as Model discovery on its page does. Started by the
 * scheduler (scheduler.ts) only with background work and changes on and
 * UPSTREAMS_FIND_MODELS_DAILY not off (index.ts).
 *
 * Each run goes through the change service as a click does: planned, then
 * sent with that plan's hash, held to the budgets and the trial list,
 * logged in the change log (by "Daily model discovery"), every temporary key
 * deleted. A key only asks `GET /v1/models` and gets the smallest cap
 * (FIND_KEY_USD): no paid request is sent. Runs follow one another until
 * every group is asked, one stops early, or a key is left over. Nothing is
 * retried at once: a search that stopped early is tried again after
 * FIND_MODELS_RETRY_MS (schedule.ts).
 */

/** Who the daily discovery's changes are made by, in the change log and the write lock. */
export const DAILY_FIND_ADMIN = { adminId: 'daily-model-search', adminName: 'Daily model discovery' } as const;

/** At most this many runs in one search: a provider's groups take far fewer (FIND_GROUPS_PER_RUN a run). */
const MAX_RUNS = 20;

export type DailyFindOutcome = 'ok' | 'nothing' | 'failed';

/** A client token as the console makes one (clientTokenSchema): 22 random characters. */
const clientToken = () => randomBytes(16).toString('base64url');

/** Your Sub2API is never written by the search (it changes only provider panels): its wire refuses. */
const refusingOwnWire: OwnWire = {
  request: async () => { throw new UpstreamsError(403, 'UPSTREAM_WRITES_OFF', 'Daily model discovery does not write to your Sub2API.'); },
};

/** The scope the daily discovery's changes run with: no administrator session, the panels' own wires. */
export function dailyFindScope(own: OwnService, panel: (upstreamId: string) => PanelWire): ChangeScope {
  return { ...DAILY_FIND_ADMIN, own, wires: () => ({ own: refusingOwnWire, panel }) };
}

/** Why a search stopped, as kept on the provider: the dashboard's own words, never another error's text. */
const reasonOf = (error: unknown) => error instanceof UpstreamsError ? error.message : 'It stopped on an unexpected error.';

/**
 * Searches one provider: asks every group it can, run after run, and keeps
 * the result on its record (`dailyFind`). Found models are kept as a click
 * keeps them (found-models.ts, through the test runs).
 */
export async function findModelsDaily(deps: { service: UpstreamService; changes: Pick<ChangeService, 'testPlan' | 'test'>; scope: ChangeScope; now(): number }, upstreamId: string): Promise<DailyFindOutcome> {
  const { service, changes, scope } = deps;
  const at = new Date(deps.now()).toISOString();
  const keep = (result: Omit<DailyFind, 'at'>) => service.noteDailyFind(upstreamId, { at, ...result });
  let left: string[];
  try {
    left = ((await service.probePlan(upstreamId)).findable ?? []).filter(group => !group.skip).map(group => group.group);
  } catch (error) {
    await keep({ ok: false, groups: 0, found: 0, message: reasonOf(error) });
    return 'failed';
  }
  if (!left.length) { await keep({ ok: true, groups: 0, found: 0 }); return 'nothing'; }
  let asked = 0, found = 0;
  let stopped: string | undefined;
  for (let runs = 0; left.length && runs < MAX_RUNS; runs++) {
    const input = { items: [], find: left.slice(0, MAX_PROBE_FIND), maxSpendUsd: FIND_SPEND_USD };
    try {
      const plan = await changes.testPlan(scope, 'price_test', upstreamId, input);
      if (plan.blocked) { stopped = plan.blocked; break; }
      // Every group left is one the server will not ask (its warnings say why): nothing more to do.
      if (!plan.find?.length) break;
      const result = await changes.test(scope, 'price_test', upstreamId, { ...input, planHash: plan.hash, clientToken: clientToken() }) as unknown as ProbeResult;
      asked += plan.find.length;
      found += (result.found ?? []).filter(item => item.ok).length;
      if (result.leftover?.length) { stopped = 'A temporary key could not be deleted: the change log offers Clean up.'; break; }
      left = [...plan.findLater ?? [], ...left.slice(MAX_PROBE_FIND)];
    } catch (error) {
      stopped = reasonOf(error);
      break;
    }
  }
  await keep({ ok: !stopped, groups: asked, found, ...(stopped ? { message: stopped } : {}) });
  return stopped ? 'failed' : 'ok';
}
