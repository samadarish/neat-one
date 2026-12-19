import { useCallback, useSyncExternalStore } from 'react';
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { platformLabels, type AccountKeyInput, type AppliedChange, type ApplyChangeInput, type ChangeKind, type ChangePlan, type ChangeRequest, type CompareView, type ConnectionTest, type DashboardSettings, type ErrorReport, type HealthReport, type HealthWindow, type LogPage, type MarginReport, type ModelTestPlanInput, type ModelTestResult, type OverviewChange, type OverviewCompare, type OverviewMargins, type OverviewOwn, type OverviewErrors, type OverviewHealth, type OverviewVerdict, type OwnBackground, type OwnPlatform, type Platform, type PriceChange, type PriceHistory, type ProbeApplyInput, type ProbePlan, type ProbePlanInput, type ProbeResult, type ProbeRunPlan, type ProviderVerdict, type RouteTestResult, type RoutingInput, type Runway, type SpeedTestPlanInput, type SyncAllResult, type TestFormatInput, type UndoPlan, type Upstream, type UpstreamDetail, type UpstreamInput, type UpstreamsMeta, type UpstreamsSummary, type WriteKind, type WriteTrial } from '@kineticrouter/portal-contract/upstreams';
import { jsonBody, portalApi, queryString } from '../../lib/api';
import { needsConnect } from './connect';
import { trialRefusal, type TrialTargets } from './trial';

/**
 * Data hooks for /portal/v1/admin/upstreams. Every key starts with 'upstreams',
 * which auth-cache.ts clears when the session stops being an active admin.
 * The provider list has a key of its own ('list'), so a change can reload the
 * list without reloading every report under 'upstreams'.
 */
const base = '/admin/upstreams';
export const upstreamKeys = {
  all: ['upstreams'] as const,
  list: ['upstreams', 'list'] as const,
  detail: (id: string) => ['upstreams', 'detail', id] as const,
  /** Every filter of one provider's logs; `logs(id, filter)` is one of them. */
  logsOf: (id: string) => ['upstreams', 'logs', id] as const,
  logs: (id: string, filter: object) => ['upstreams', 'logs', id, filter] as const,
  history: (id: string) => ['upstreams', 'history', id] as const,
  probePlan: (id: string) => ['upstreams', 'probe-plan', id] as const,
  compare: ['upstreams', 'compare'] as const,
  /** Price changes (Prices → Price changes, a provider's Price changes tab). */
  changes: ['upstreams', 'changes'] as const,
  settings: ['upstreams', 'settings'] as const,
  catalog: ['upstreams', 'catalog'] as const,
  own: ['upstreams', 'own'] as const,
  margins: ['upstreams', 'margins'] as const,
  meta: ['upstreams', 'meta'] as const,
  health: ['upstreams', 'health'] as const,
  errors: ['upstreams', 'errors'] as const,
  changeLog: ['upstreams', 'change-log'] as const,
  runway: ['upstreams', 'runway'] as const,
  verdicts: ['upstreams', 'verdicts'] as const,
  /** The section tabs' and bars' counts (useSummary). */
  summary: ['upstreams', 'summary'] as const,
};

/**
 * What each change can alter, so only those reads are loaded again. Health and
 * Errors read themselves again every minute, so a provider's sync leaves them
 * to that. A change that can alter almost anything (saving or removing a
 * provider, settings, a change on your Sub2API or a panel) still reloads
 * everything under 'upstreams'.
 */
export const touchedBy = {
  /** A provider's sync: its list row, page, logs, price history and price-test candidates, and every report that weighs its prices or balance. Matching your accounts to its keys runs after a sync too (own). A sync also settles price tests' charges, which rewrites their change-log lines (changeLog). */
  sync: (id: string): QueryKey[] => [upstreamKeys.list, upstreamKeys.detail(id), upstreamKeys.logsOf(id), upstreamKeys.history(id), upstreamKeys.probePlan(id), upstreamKeys.compare, upstreamKeys.changes, upstreamKeys.margins, upstreamKeys.verdicts, upstreamKeys.runway, upstreamKeys.own, upstreamKeys.changeLog, upstreamKeys.summary],
  /** A free quick test of a provider's addresses: only that provider's list row and page. */
  provider: (id: string): QueryKey[] => [upstreamKeys.list, upstreamKeys.detail(id)],
  /** A Connect: that provider's list row and page, and the tabs' counts (it ends a "Connect" item). A sync it starts is followed like any other. */
  connect: (id: string): QueryKey[] => [upstreamKeys.list, upstreamKeys.detail(id), upstreamKeys.summary],
  /** Reading your Sub2API again: everything worked out from it. Provider data stays as it is. */
  ownRead: [upstreamKeys.own, upstreamKeys.margins, upstreamKeys.compare, upstreamKeys.changes, upstreamKeys.verdicts, upstreamKeys.runway, upstreamKeys.health, upstreamKeys.errors, upstreamKeys.summary] as QueryKey[],
  /** How a group's cost is split between its providers (kept in this dashboard only): your groups, margins, verdicts, whom a price change affects, Compare prices' "In use" marks (worked out from margins), and the tabs' counts. */
  routing: [upstreamKeys.own, upstreamKeys.margins, upstreamKeys.compare, upstreamKeys.verdicts, upstreamKeys.changes, upstreamKeys.summary] as QueryKey[],
  /** Which provider group or key an account counts for: every report that ties your traffic to a provider (Compare prices' "In use" marks too), and the tabs' counts. */
  account: [upstreamKeys.own, upstreamKeys.margins, upstreamKeys.compare, upstreamKeys.verdicts, upstreamKeys.changes, upstreamKeys.runway, upstreamKeys.health, upstreamKeys.errors, upstreamKeys.summary] as QueryKey[],
  everything: [upstreamKeys.all] as QueryKey[],
};

/** Marks these reads stale; the ones on screen load again. `cancelRefetch: false` leaves a read already on its way alone instead of starting it over. */
export function refreshReads(client: QueryClient, keys: QueryKey[], options?: { cancelRefetch?: boolean }): Promise<void> {
  return Promise.all(keys.map(queryKey => client.invalidateQueries({ queryKey }, options))).then(() => undefined);
}

/** Whether this server shows sample data or real panels, and whether changes and background work are on. */
export function useUpstreamsMeta(enabled = true) {
  return useQuery({ queryKey: upstreamKeys.meta, queryFn: ({ signal }) => portalApi<UpstreamsMeta>(`${base}/meta`, { signal }), staleTime: Infinity, enabled });
}

/**
 * Why changes are off, shown beside every control that would change your
 * Sub2API or spend a provider's balance. Live mode refuses them on the server
 * unless ENABLE_UPSTREAM_WRITES is on (403 UPSTREAM_WRITES_OFF); demo mode
 * simulates them all.
 */
export const WRITES_OFF = 'Changes are switched off on this server: the dashboard only reads for now.';

/**
 * Stage 4: what runs by itself, said once in the live pill after the changes
 * sentence. UPSTREAMS_BACKGROUND on with SUB2API_ADMIN_API_KEY set, on without
 * the key, and off.
 */
export const BACKGROUND_ON = 'Runs by itself: providers sync every 30 minutes and your Sub2API is read every minute.';
export const BACKGROUND_NO_KEY = 'Providers sync every 30 minutes. Background reading of your Sub2API is off (no SUB2API_ADMIN_API_KEY): it is read while an admin has the dashboard open.';
export const BACKGROUND_OFF = 'Background work is off: providers sync when you press Sync, and your Sub2API is read while an admin has the dashboard open.';
/** The live pill's background sentence. A server without the Stage 4 fields says the background work is off. */
export const backgroundText = (meta: Pick<UpstreamsMeta, 'background' | 'backgroundOwn'>) =>
  !meta.background ? BACKGROUND_OFF : meta.backgroundOwn ? BACKGROUND_ON : BACKGROUND_NO_KEY;

const sameDay = (left: Date, right: Date) => left.toDateString() === right.toDateString();
/** "9 Dec". */
export const dayText = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
/** "14:02" today, "9 Dec, 14:02" on another day, in the viewer's own clock. */
export function clockText(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return sameDay(at, new Date(now)) ? time : `${dayText(iso)}, ${time}`;
}
/** "next about 14:30", or "next: due now" once that time has come. */
export const nextText = (iso: string, now = Date.now()) => Date.parse(iso) <= now ? 'next: due now' : `next about ${clockText(iso, now)}`;

/**
 * When the background sync of a provider comes next, for the Last sync fact
 * and the list's hover: undefined while background work is off (the server
 * sends no time), and why it is left out when the server skips it (a sign-in
 * the panel refused, or a browser sign-in still to connect).
 */
export function nextSyncText(upstream: Pick<Upstream, 'nextSyncAt' | 'auth'>, now = Date.now()): string | undefined {
  if (upstream.nextSyncAt === undefined) return undefined;
  if (upstream.nextSyncAt === null) return `Not synced in the background: ${needsConnect(upstream) ? 'connect it first' : 'fix the sign-in first'}`;
  return nextText(upstream.nextSyncAt, now);
}

/** A sentence from the server as a clause after a colon: "Your Sub2API refused…" becomes "your Sub2API refused…", without the full stop. */
export function asClause(text: string): string {
  const trimmed = text.trim().replace(/[.!]+$/, '');
  const first = trimmed.split(/\s/, 1)[0] ?? '';
  return /^[A-Z][a-z’']*$/.test(first) ? trimmed.charAt(0).toLowerCase() + trimmed.slice(1) : trimmed;
}
/** A clause from the server as a sentence of its own: capital first letter, full stop. */
export function asSentence(text: string): string {
  const trimmed = text.trim().replace(/[.!]+$/, '');
  return trimmed ? `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}.` : '';
}

/** "Background work has not run since 14:02", or "… yet" when no server has run it. */
export const stalledText = (background: Pick<OwnBackground, 'runnerAt'>, now = Date.now()) =>
  background.runnerAt ? `Background work has not run since ${clockText(background.runnerAt, now)}` : 'Background work has not run yet';

/**
 * Background reading of your Sub2API in the words of the "Your Sub2API" fact:
 * a line for how it goes (stalled, failing, or when it last read), and a line
 * for an ops list the key could not read. Nothing while background work is
 * off (the server sends nothing), and no status line while there is no key
 * and the work runs (the live pill says so).
 */
export function ownBackgroundLines(background: OwnBackground | undefined, now = Date.now()): { status: { text: string; danger: boolean } | null; ops: string | null } {
  if (!background) return { status: null, ops: null };
  const ops = background.own !== 'off' && background.opsMessage?.trim() ? asSentence(background.opsMessage) : null;
  if (background.stalled) return { status: { text: `${stalledText(background, now)}.`, danger: true }, ops };
  if (background.own === 'failing') {
    const since = background.failingSince ? `has failed since ${clockText(background.failingSince, now)}` : 'is failing';
    const why = background.message?.trim() ? `: ${asClause(background.message)}` : '';
    return { status: { text: `Background reading ${since}${why}. Pages still read it with your own session.`, danger: true }, ops };
  }
  if (background.own === 'ok') return { status: { text: `Read in the background every minute${background.lastReadAt ? `, last at ${clockText(background.lastReadAt, now)}` : ''}.`, danger: false }, ops };
  return { status: null, ops };
}

/** What each kind of change is called when UPSTREAMS_WRITE_KINDS leaves it out (the server's own wording). */
const kindOffText: Record<WriteKind, string> = {
  accounts_route: 'Address switches are not switched on yet on this server.',
  model_routing: 'Changes to who serves a model are not switched on yet on this server.',
  setup: 'Set-ups are not switched on yet on this server.',
  price_test: 'Price tests and model speed tests are not switched on yet on this server.',
};
export const kindOffReason = (kind: WriteKind) => kindOffText[kind];
export const platformOffReason = (platform: Platform) => `Changes on ${platformLabels[platform]} panels are not switched on on this server.`;
/** The write kind a change counts as: a model speed test is a price test; deleting paused accounts is a change of who serves a model. */
export const writeKindOf = (kind: ChangeKind): WriteKind => kind === 'speed_test' ? 'price_test' : kind === 'remove_accounts' ? 'model_routing' : kind;

/** "a, b and c". */
export const listText = (items: string[]) => items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** Trial mode (UPSTREAMS_WRITE_ALLOW) in one sentence, for the change dialogs. */
export function trialText(trial: WriteTrial): string {
  const part = (ids: string[], one: string, many: string) => ids.length ? `${ids.length === 1 ? one : many} ${listText(ids)}` : '';
  const parts = [part(trial.groups, 'group', 'groups'), part(trial.accounts, 'account', 'accounts'), part(trial.providers, 'provider', 'providers')].filter(Boolean);
  return `Trial mode: changes limited to ${parts.length ? parts.join(', ') : 'nothing yet'}. Anything else is refused before it is sent.`;
}

export type DashboardMode = {
  live: boolean;
  /** Demo mode: every change is simulated in memory. */
  simulated: boolean;
  /** Why no change can be sent at all (live mode with changes switched off); undefined while they work. */
  writesOff?: string;
  /** UPSTREAMS_WRITE_ALLOW in force: the dialogs say so. */
  trial: string | null;
  /**
   * Why one control is off, or undefined while it works: changes off first,
   * then its kind (UPSTREAMS_WRITE_KINDS), then the panel types it touches
   * (UPSTREAMS_WRITE_PLATFORMS). Undo, clean-up and Check again pass no kind.
   */
  offFor(kind?: WriteKind, platforms?: Array<Platform | null | undefined>): string | undefined;
  /**
   * Why trial mode would refuse a change of this kind to these targets before
   * sending anything (lib/trial.ts), or undefined. Only for a send or apply
   * whose targets are known up front: undo, clean-up and Check again never ask.
   */
  trialOff(kind: WriteKind, targets: TrialTargets): string | undefined;
};

/** Real panels or sample data, and why a change is off. A server without the Stage 3 fields allows every kind and panel type. */
export function useDashboardMode(): DashboardMode {
  const meta = useUpstreamsMeta().data;
  const live = meta?.mode === 'live';
  const writesOff = live && !meta?.writes ? WRITES_OFF : undefined;
  const kinds = meta?.writeKinds, panels = meta?.writePlatforms;
  return {
    live, simulated: meta?.mode === 'demo', writesOff,
    trial: meta?.trial ? trialText(meta.trial) : null,
    offFor: (kind, platforms = []) => {
      if (writesOff) return writesOff;
      if (kind && kinds && !kinds.includes(kind)) return kindOffReason(kind);
      const off = panels ? platforms.find((platform): platform is Platform => Boolean(platform) && !panels.includes(platform!)) : undefined;
      return off ? platformOffReason(off) : undefined;
    },
    trialOff: (kind, targets) => trialRefusal(meta?.trial, kind, targets),
  };
}

/** Sub2API in simple mode (C27): groups do not limit which accounts serve, so set-ups and changes to who serves a model are refused. */
export const SIMPLE_MODE = 'Your Sub2API runs in simple mode: groups do not limit which accounts serve customers.';

/** The simple-mode sentence when your Sub2API runs in simple mode (its run mode, or a group read without Model Routing), else undefined. */
export function useSimpleMode(): string | undefined {
  const own = useOwn().data;
  return own && (own.runMode === 'simple' || own.groups.some(group => group.routingMissing)) ? SIMPLE_MODE : undefined;
}

/**
 * Why a change of this kind is off here, or undefined while it works: the
 * mode's reason, and for set-ups and changes to who serves a model, simple mode.
 */
export function useChangeOff(kind: WriteKind, platforms: Array<Platform | null | undefined> = []): string | undefined {
  const mode = useDashboardMode();
  const simple = useSimpleMode();
  return mode.offFor(kind, platforms) ?? (kind === 'setup' || kind === 'model_routing' ? simple : undefined);
}

/** The error code of a failed request, if it has one. */
export const errorCode = (error: unknown): string | undefined =>
  error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;

/** Your Sub2API answers 423 to every admin read until the signed-in admin accepts its compliance notice. */
export const COMPLIANCE_REQUIRED = 'SUB2API_COMPLIANCE_REQUIRED';

/** True while any of the dashboard's reads is refused because your Sub2API's compliance notice is not accepted yet. */
export function useComplianceRequired(): boolean {
  const cache = useQueryClient().getQueryCache();
  const subscribe = useCallback((notify: () => void) => cache.subscribe(notify), [cache]);
  return useSyncExternalStore(subscribe, () => cache.findAll({ queryKey: upstreamKeys.all }).some(query => errorCode(query.state.error) === COMPLIANCE_REQUIRED));
}

/** A note a report carries about how it was read, such as ops monitoring being off or only the latest requests being read. */
export type ReportNote = { kind: string; text: string };

/** The notes a report carries. Read defensively: a server that sends none, or sends something else, shows none. */
export function reportNotes(report: unknown): ReportNote[] {
  const notes = report && typeof report === 'object' ? (report as { notes?: unknown }).notes : undefined;
  if (!Array.isArray(notes)) return [];
  return notes.flatMap(note => {
    if (!note || typeof note !== 'object') return [];
    const { kind, text } = note as { kind?: unknown; text?: unknown };
    return typeof text === 'string' && text.trim() ? [{ kind: typeof kind === 'string' ? kind : 'note', text: text.trim() }] : [];
  });
}

/** When your Sub2API's data behind a report was read; a server without readAt says when the report was worked out. */
export const readTimeOf = (report: { readAt?: string; generatedAt: string }) => report.readAt ?? report.generatedAt;

/**
 * Following a sync the server says is running (`syncing`: Sync now, a new
 * provider, a Connect): read again every second at first, then every 2 s,
 * then every 5 s, and not at all after 3 minutes, so an open tab never polls
 * for ever. A provider waiting for Connect, or whose sign-in the panel
 * refused, is never syncing, so it is not followed.
 */
export const SYNC_FOLLOW_STEPS = [{ untilMs: 10_000, everyMs: 1_000 }, { untilMs: 30_000, everyMs: 2_000 }, { untilMs: 180_000, everyMs: 5_000 }] as const;
/** How often to read again this long after a sync started being followed, or false once it is no longer followed. */
export const syncFollowMs = (elapsedMs: number): number | false => SYNC_FOLLOW_STEPS.find(step => elapsedMs < step.untilMs)?.everyMs ?? false;

/**
 * Background syncs (only while background work is on: the server sends
 * `nextSyncAt` then): one read again shortly after the earliest provider was
 * due, so balances and Last sync do not go stale on an open page. Never
 * sooner than a minute after the last read, and 5 minutes after it when that
 * time had already passed when it was read (the background work is behind).
 */
export const BACKGROUND_READ = { settleMs: 20_000, minMs: 60_000, behindMs: 300_000, maxMs: 1_800_000 } as const;
/** Milliseconds until the next read again for background syncs, or false when none is coming (background work off). `readAt`: when the list was read. */
export function backgroundReadMs(upstreams: Array<Pick<Upstream, 'nextSyncAt'>>, readAt: number, now = Date.now()): number | false {
  let next = Infinity;
  for (const upstream of upstreams) {
    const at = typeof upstream.nextSyncAt === 'string' ? Date.parse(upstream.nextSyncAt) : NaN;
    if (at < next) next = at;
  }
  if (next === Infinity) return false;
  const target = next > readAt ? Math.max(next + BACKGROUND_READ.settleMs, readAt + BACKGROUND_READ.minMs) : readAt + BACKGROUND_READ.behindMs;
  // From the last read, not from now: a page drawn again meanwhile does not push the read back.
  return Math.max(1_000, Math.min(target, readAt + BACKGROUND_READ.maxMs) - now);
}

/** When each query started following a sync (SYNC_FOLLOW_STEPS). */
const followedSince = new WeakMap<object, number>();
const notFound = (error: unknown) => Boolean(error && typeof error === 'object' && 'status' in error && (error as { status?: unknown }).status === 404);
type ReadState = { dataUpdatedAt: number; errorUpdatedAt?: number; status?: string; error?: unknown };
/** Milliseconds until the next read again, or false for none. Exported for the tests. */
export function readAgainMs(query: { state: ReadState }, upstreams: Upstream[] | undefined, now = Date.now()): number | false {
  if (!upstreams) return false;
  const { state } = query;
  if (state.status === 'error') {
    // The last read failed (the provider was removed, or the server is stopped): a provider that is gone is not read again,
    // and anything else waits BACKGROUND_READ.behindMs from the later of the last read and the failure, so an open page never polls every second.
    followedSince.delete(query);
    if (notFound(state.error)) return false;
    if (!upstreams.some(upstream => upstream.syncing || typeof upstream.nextSyncAt === 'string')) return false;
    return Math.max(1_000, Math.max(state.dataUpdatedAt, state.errorUpdatedAt ?? 0) + BACKGROUND_READ.behindMs - now);
  }
  if (upstreams.some(upstream => upstream.syncing)) {
    const since = followedSince.get(query) ?? now;
    followedSince.set(query, since);
    const every = syncFollowMs(now - since);
    if (every !== false) return every;
  } else followedSince.delete(query);
  return backgroundReadMs(upstreams, query.state.dataUpdatedAt, now);
}

/**
 * When a sync the page was following ends (a provider read as syncing is read
 * as not syncing), the reports its new data feeds are loaded again
 * (touchedBy.sync), once per sync however many hooks show the list.
 */
const watchedClients = new WeakSet<QueryClient>();
function watchSyncs(client: QueryClient): void {
  if (watchedClients.has(client)) return;
  watchedClients.add(client);
  const syncing = new Set<string>();
  client.getQueryCache().subscribe(event => {
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    const [root, part] = event.query.queryKey as unknown[];
    if (root !== 'upstreams' || (part !== 'list' && part !== 'detail')) return;
    const data = event.query.state.data as Upstream[] | UpstreamDetail | undefined;
    const upstreams = Array.isArray(data) ? data : data?.upstream ? [data.upstream] : [];
    const finished: string[] = [];
    for (const upstream of upstreams) {
      if (upstream.syncing) syncing.add(upstream.id);
      else if (syncing.delete(upstream.id)) finished.push(upstream.id);
    }
    // A provider removed while syncing is no longer followed.
    if (Array.isArray(data)) { const ids = new Set(data.map(upstream => upstream.id)); for (const id of syncing) if (!ids.has(id)) syncing.delete(id); }
    if (finished.length) void refreshReads(client, [...new Map(finished.flatMap(touchedBy.sync).map(key => [JSON.stringify(key), key])).values()], { cancelRefetch: false });
  });
}

export function useUpstreams() {
  watchSyncs(useQueryClient());
  return useQuery({
    queryKey: upstreamKeys.list,
    queryFn: ({ signal }) => portalApi<Upstream[]>(base, { signal }),
    refetchInterval: query => readAgainMs(query, query.state.data),
  });
}

export function useUpstream(id: string) {
  watchSyncs(useQueryClient());
  return useQuery({
    queryKey: upstreamKeys.detail(id),
    queryFn: ({ signal }) => portalApi<UpstreamDetail>(`${base}/${encodeURIComponent(id)}`, { signal }),
    refetchInterval: query => readAgainMs(query, query.state.data ? [query.state.data.upstream] : undefined),
  });
}

/** Fallback for a rolling deploy while the server still sends the older comparison. */
export function useUpstreamDetails(ids: string[]) {
  return useQueries({
    queries: ids.map(id => ({ queryKey: upstreamKeys.detail(id), queryFn: ({ signal }: { signal: AbortSignal }) => portalApi<UpstreamDetail>(`${base}/${encodeURIComponent(id)}`, { signal }) })),
  });
}

export function useLogs(id: string, filter: { group?: string; model?: string; derivedOnly?: boolean }, enabled = true) {
  return useQuery({
    queryKey: upstreamKeys.logs(id, filter),
    queryFn: ({ signal }) => portalApi<LogPage>(`${base}/${encodeURIComponent(id)}/logs${queryString({ group: filter.group, model: filter.model, derivedOnly: filter.derivedOnly || undefined })}`, { signal }),
    enabled,
  });
}

/**
 * Compare prices (CompareView): each model's cheapest few provider groups, one
 * provider's (`provider`), or every provider group of one model (`model`,
 * “Show all”, read only while `enabled`).
 */
export function useCompare(group?: string, filter: { provider?: string; model?: string } = {}, enabled = true) {
  const { provider, model } = filter;
  return useQuery({
    queryKey: [...upstreamKeys.compare, group ?? '', provider ?? '', model ?? ''],
    queryFn: ({ signal }) => portalApi<CompareView>(`${base}/compare${queryString({ group, provider, model })}`, { signal }),
    enabled,
  });
}

export function useChanges(upstreamId?: string) {
  return useQuery({ queryKey: [...upstreamKeys.changes, upstreamId ?? ''], queryFn: ({ signal }) => portalApi<PriceChange[]>(`${base}/changes${queryString({ upstream: upstreamId })}`, { signal }) });
}

export function usePriceHistory(id: string, group: string | undefined, model: string | undefined) {
  return useQuery({
    queryKey: [...upstreamKeys.history(id), group, model],
    queryFn: ({ signal }) => portalApi<PriceHistory>(`${base}/${encodeURIComponent(id)}/history${queryString({ group, model })}`, { signal }),
    enabled: Boolean(group && model),
  });
}

/** What can be price-tested at a provider: the candidates. */
export function useProbePlan(id: string, enabled: boolean) {
  return useQuery({ queryKey: upstreamKeys.probePlan(id), queryFn: ({ signal }) => portalApi<ProbePlan>(`${base}/${encodeURIComponent(id)}/probe`, { signal }), enabled });
}

/**
 * How test requests go to a Sub2API group type the dashboard does not know
 * (TestFormat): your choice, or `api: null` to let the provider's logs or the
 * model's name pick again. Kept by the dashboard only. The server answers the
 * list of what can be tested, which replaces the one on screen; runs worked
 * out before are worked out again.
 */
export function useSetTestFormat(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: TestFormatInput) => portalApi<ProbePlan>(`${base}/${encodeURIComponent(id)}/test-format`, { method: 'PUT', ...jsonBody(input) }),
    onSuccess: plan => {
      client.setQueryData(upstreamKeys.probePlan(id), plan);
      void refreshReads(client, [[...upstreamKeys.all, 'probe-run-plan', id], [...upstreamKeys.all, 'speed-test-plan', id]]);
    },
  });
}

/**
 * A run of price tests worked out before it is sent: its requests, what it may
 * spend, today's budgets and the hash Send carries. Follows the choices on
 * screen, keeping the last run visible while the next one loads.
 */
export function useProbeRunPlan(id: string, input: ProbePlanInput | null) {
  return useQuery({
    queryKey: [...upstreamKeys.all, 'probe-run-plan', id, input],
    queryFn: ({ signal }) => portalApi<ProbeRunPlan>(`${base}/${encodeURIComponent(id)}/probe/plan`, { method: 'POST', ...jsonBody(input), signal }),
    enabled: input !== null, placeholderData: keepPreviousData, retry: false, gcTime: 0,
  });
}

/** The model speed test worked out before it is sent, the same way. */
export function useSpeedTestPlan(id: string, input: SpeedTestPlanInput | null) {
  return useQuery({
    queryKey: [...upstreamKeys.all, 'speed-test-plan', id, input],
    queryFn: ({ signal }) => portalApi<ProbeRunPlan>(`${base}/${encodeURIComponent(id)}/routes/test/plan`, { method: 'POST', ...jsonBody(input), signal }),
    enabled: input !== null, placeholderData: keepPreviousData, retry: false, gcTime: 0,
  });
}

/** A quick test of one model worked out before it is sent, the same way. Its request count comes from Settings. */
export function useModelTestPlan(id: string, input: ModelTestPlanInput | null) {
  return useQuery({
    queryKey: [...upstreamKeys.all, 'model-test-plan', id, input],
    queryFn: ({ signal }) => portalApi<ProbeRunPlan>(`${base}/${encodeURIComponent(id)}/model-test/plan`, { method: 'POST', ...jsonBody(input), signal }),
    enabled: input !== null, placeholderData: keepPreviousData, retry: false, gcTime: 0,
  });
}

/**
 * Every request that changes something or spends a balance, in Stage 3's
 * shape: the preview's hash and the click's client token. Apply, retry, undo
 * and check wait up to 150 s, tests 300 s (a run of many models takes up to
 * about 4 minutes, 13 Dec 2026); past that the console follows the
 * change by its client token (lib/changes.ts).
 */
export const CHANGE_WAIT_MS = 150_000;
export const TEST_WAIT_MS = 300_000;
export const changesApi = {
  apply: (input: ApplyChangeInput) => portalApi<AppliedChange>(`${base}/own/apply`, { method: 'POST', ...jsonBody(input) }, CHANGE_WAIT_MS),
  retryPlan: (id: string, signal?: AbortSignal) => portalApi<ChangePlan>(`${base}/own/log/${encodeURIComponent(id)}/retry/plan`, { method: 'POST', signal }),
  retry: (id: string, input: { planHash: string; clientToken: string }) => portalApi<AppliedChange>(`${base}/own/log/${encodeURIComponent(id)}/retry`, { method: 'POST', ...jsonBody(input) }, CHANGE_WAIT_MS),
  undoPlan: (id: string, signal?: AbortSignal) => portalApi<UndoPlan>(`${base}/own/log/${encodeURIComponent(id)}/undo/plan`, { method: 'POST', signal }),
  undo: (id: string, input: { planHash: string; clientToken: string; confirm?: boolean }) => portalApi<AppliedChange>(`${base}/own/log/${encodeURIComponent(id)}/undo`, { method: 'POST', ...jsonBody(input) }, CHANGE_WAIT_MS),
  check: (id: string, input: { clientToken: string }) => portalApi<AppliedChange>(`${base}/own/log/${encodeURIComponent(id)}/check`, { method: 'POST', ...jsonBody(input) }, CHANGE_WAIT_MS),
  /** The change a client token started, or null while there is none (404). */
  byClient: async (token: string): Promise<AppliedChange | null> => {
    try {
      const found = await portalApi<AppliedChange | AppliedChange[] | null>(`${base}/own/log${queryString({ client: token })}`);
      return (Array.isArray(found) ? found[0] : found) ?? null;
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 404) return null;
      throw error;
    }
  },
  /** The next run of a price test that sends everything ticked, worked out the same way as the one shown (useProbeRunPlan). */
  probePlan: (id: string, input: ProbePlanInput) => portalApi<ProbeRunPlan>(`${base}/${encodeURIComponent(id)}/probe/plan`, { method: 'POST', ...jsonBody(input) }),
  probe: (id: string, input: ProbeApplyInput) => portalApi<ProbeResult>(`${base}/${encodeURIComponent(id)}/probe`, { method: 'POST', ...jsonBody(input) }, TEST_WAIT_MS),
  speedTest: (id: string, input: SpeedTestPlanInput & { planHash: string; clientToken: string }) =>
    portalApi<Upstream & { changeId?: string }>(`${base}/${encodeURIComponent(id)}/routes/test`, { method: 'POST', ...jsonBody({ mode: 'model', ...input }) }, TEST_WAIT_MS),
  /** A quick test of one model in one group: its figures, kept as the model's newest quick test. */
  modelTest: (id: string, input: ModelTestPlanInput & { planHash: string; clientToken: string }) =>
    portalApi<ModelTestResult>(`${base}/${encodeURIComponent(id)}/model-test`, { method: 'POST', ...jsonBody(input) }, TEST_WAIT_MS),
  /** What a provider still has that this dashboard made, read fresh (keys and accounts removed by hand become removed). */
  madeCheck: (id: string) => portalApi<unknown>(`${base}/${encodeURIComponent(id)}/made/check`, { method: 'POST' }, 60_000),
};

export function useOverviewOwn() {
  return useQuery({ queryKey: [...upstreamKeys.own, 'overview'], queryFn: ({ signal }) => portalApi<OverviewOwn>(`${base}/own?view=overview`, { signal }) });
}

export function useOverviewMargins() {
  return useQuery({ queryKey: [...upstreamKeys.margins, 'overview'], queryFn: ({ signal }) => portalApi<OverviewMargins>(`${base}/margins?view=overview`, { signal }) });
}

export function useOwn() {
  return useQuery({ queryKey: upstreamKeys.own, queryFn: ({ signal }) => portalApi<OwnPlatform>(`${base}/own`, { signal }) });
}

export function useMargins() {
  return useQuery({ queryKey: upstreamKeys.margins, queryFn: ({ signal }) => portalApi<MarginReport>(`${base}/margins`, { signal }) });
}

export function useRefreshOwn() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: () => portalApi<OwnPlatform>(`${base}/own/refresh`, { method: 'POST' }, 30_000), onSuccess: () => refresh(touchedBy.ownRead) });
}

export function useSetRouting() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ groupId, input }: { groupId: string; input: RoutingInput | null }) => input
      ? portalApi<OwnPlatform>(`${base}/own/routing/${encodeURIComponent(groupId)}`, { method: 'PUT', ...jsonBody(input) })
      : portalApi<OwnPlatform>(`${base}/own/routing/${encodeURIComponent(groupId)}`, { method: 'DELETE' }),
    onSuccess: () => refresh(touchedBy.routing),
  });
}

export function useSetAccountGroup() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ accountId, upstreamId, group }: { accountId: string; upstreamId: string; group: string }) => portalApi<OwnPlatform>(`${base}/own/accounts/${encodeURIComponent(accountId)}`, { method: 'PUT', ...jsonBody({ upstreamId, group }) }),
    onSuccess: () => refresh(touchedBy.account),
  });
}

/**
 * Which provider key one of your upstream accounts uses, chosen by hand; `key: null`
 * clears the choice so the automatic match counts again. A choice in this
 * dashboard only: nothing is sent to your Sub2API or the provider.
 */
export function useSetAccountKey() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ accountId, input }: { accountId: string; input: AccountKeyInput }) => portalApi<OwnPlatform>(`${base}/own/accounts/${encodeURIComponent(accountId)}/key`, { method: 'PUT', ...jsonBody(input) }),
    onSuccess: () => refresh(touchedBy.account),
  });
}

export function useSettings() {
  return useQuery({ queryKey: upstreamKeys.settings, queryFn: ({ signal }) => portalApi<DashboardSettings>(`${base}/settings`, { signal }), staleTime: Infinity });
}

export function useCatalog() {
  return useQuery({ queryKey: upstreamKeys.catalog, queryFn: ({ signal }) => portalApi<Array<{ id: string; name: string; vendor: string }>>(`${base}/catalog`, { signal }), staleTime: Infinity });
}

/** Loads these reads again (touchedBy). */
function useRefresh() {
  const client = useQueryClient();
  return useCallback((keys: QueryKey[]) => refreshReads(client, keys), [client]);
}

/** Saving a provider reloads everything: its name, addresses and funding feed every report, and its addresses decide which of your accounts buy from it. */
export function useSaveUpstream() {
  const refresh = useRefresh();
  // Login material must not become mutation variables or wait in an offline retry queue.
  return useCallback(async (input: UpstreamInput, id?: string) => {
    const saved = await portalApi<Upstream>(id ? `${base}/${encodeURIComponent(id)}` : base, { method: id ? 'PATCH' : 'POST', redirect: 'error', ...jsonBody(input) });
    await refresh(touchedBy.everything);
    return saved;
  }, [refresh]);
}

export function testConnection(input: UpstreamInput, id: string | undefined, signal: AbortSignal) {
  return portalApi<ConnectionTest>(`${base}/test-connection`, { method: 'POST', redirect: 'error', signal, ...jsonBody({ ...input, id }) }, 30_000);
}

export function useSyncUpstream() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (id: string) => portalApi<UpstreamDetail>(`${base}/${encodeURIComponent(id)}/sync`, { method: 'POST' }, 60_000), onSettled: (_data, _error, id) => refresh(touchedBy.sync(id)) });
}

/** Sync all: starts a sync of every provider that can be synced. The list then shows each one syncing and follows it until it ends. */
export function useSyncAll() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => portalApi<SyncAllResult>(`${base}/sync-all`, { method: 'POST' }),
    onSettled: () => client.invalidateQueries({ queryKey: upstreamKeys.list }),
  });
}

/** What Sync all says when it starts: how many it syncs, and the ones left out with why (the first three named). */
export function syncAllText(result: SyncAllResult): string {
  const parts = [result.started ? `Syncing ${result.started} provider${result.started === 1 ? '' : 's'}, two at a time.` : 'No provider was synced.'];
  if (result.already) parts.push(`${result.already} ${result.already === 1 ? 'was' : 'were'} syncing already.`);
  if (result.skipped.length) {
    const named = result.skipped.slice(0, 3).map(item => `${item.name}: ${item.why}`).join('; ');
    parts.push(`Left out: ${named}${result.skipped.length > 3 ? `; and ${result.skipped.length - 3} more` : ''}.`);
  }
  return parts.join(' ');
}

/** Removing a provider reloads everything: it leaves every report. */
export function useDeleteUpstream() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (id: string) => portalApi<{ deleted: true }>(`${base}/${encodeURIComponent(id)}`, { method: 'DELETE' }), onSuccess: () => refresh(touchedBy.everything) });
}

export function useSaveSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (settings: DashboardSettings) => portalApi<DashboardSettings>(`${base}/settings`, { method: 'PUT', ...jsonBody(settings) }),
    // Everything: the exchange rate, the selling price and the model names feed every report.
    onSuccess: settings => { client.setQueryData(upstreamKeys.settings, settings); void refreshReads(client, touchedBy.everything); },
    // Saved elsewhere since they were read: read them again, so the next save carries the new revision.
    onError: error => { if (errorCode(error) === 'SETTINGS_CHANGED') void client.invalidateQueries({ queryKey: upstreamKeys.settings }); },
  });
}

/** Times the addresses typed into the provider form, before it is saved. */
export function useRouteDraftTest() {
  return useMutation({
    mutationFn: (input: { baseUrl: string; routes: Array<{ url: string; label: string }> }) =>
      portalApi<{ results: RouteTestResult[]; fastest: string | null }>(`${base}/route-test`, { method: 'POST', ...jsonBody(input) }, 30_000),
  });
}

/** Times every address of a saved provider again with the free quick test. The model speed test is a change: SpeedTestModal. */
export function useTestRoutes() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id }: { id: string }) => portalApi<Upstream>(`${base}/${encodeURIComponent(id)}/routes/test`, { method: 'POST', ...jsonBody({ mode: 'quick' }) }, 60_000),
    onSuccess: (_data, { id }) => refresh(touchedBy.provider(id)),
  });
}

// Keep slim summaries separate from the full report caches. Prefix invalidation refreshes both.
export function useOverviewCompare() {
  return useQuery({
    queryKey: [...upstreamKeys.compare, 'overview'],
    queryFn: ({ signal }) => portalApi<OverviewCompare>(`${base}/compare?view=overview`, { signal }),
  });
}

export function useOverviewHealth() {
  return useQuery({
    queryKey: [...upstreamKeys.health, '24h', 'overview'],
    queryFn: ({ signal }) => portalApi<OverviewHealth>(`${base}/health?window=24h&view=overview`, { signal }),
    refetchInterval: 60_000,
  });
}

export function useOverviewErrors() {
  return useQuery({
    queryKey: [...upstreamKeys.errors, '24h', 'overview'],
    queryFn: ({ signal }) => portalApi<OverviewErrors>(`${base}/errors?window=24h&view=overview`, { signal }),
    refetchInterval: 60_000,
  });
}

export function useOverviewVerdicts() {
  return useQuery({
    queryKey: [...upstreamKeys.verdicts, 'overview'],
    queryFn: ({ signal }) => portalApi<OverviewVerdict[]>(`${base}/verdicts?view=overview`, { signal }),
  });
}

/** Health of every model in every provider group, from your own Sub2API's traffic. Refreshed every minute. */
export function useHealth(window: HealthWindow) {
  return useQuery({
    queryKey: [...upstreamKeys.health, window],
    queryFn: ({ signal }) => portalApi<HealthReport>(`${base}/health${queryString({ window })}`, { signal }),
    refetchInterval: 60_000,
  });
}

/** Every failure, from your Sub2API and the providers' own error logs, grouped into issues. Refreshed every minute. */
export function useErrors(window: HealthWindow) {
  return useQuery({
    queryKey: [...upstreamKeys.errors, window],
    queryFn: ({ signal }) => portalApi<ErrorReport>(`${base}/errors${queryString({ window })}`, { signal }),
    refetchInterval: 60_000,
  });
}

/**
 * A change worked out before it is made: the requests it would send, its
 * warnings, and each model's cost before and after. Follows the choices on
 * screen, keeping the last plan visible while the next one loads.
 */
export function usePlan(request: ChangeRequest | null) {
  return useQuery({
    queryKey: [...upstreamKeys.all, 'plan', request],
    queryFn: ({ signal }) => portalApi<ChangePlan>(`${base}/own/plan`, { method: 'POST', ...jsonBody(request), signal }),
    enabled: request !== null, placeholderData: keepPreviousData, retry: false, gcTime: 0,
  });
}

const followChanges = (log?: OverviewChange[]) =>
  log?.some(change => change.state === 'applying' || change.state === 'undoing') ? 3_000 : false;

export function useOverviewChangeLog() {
  return useQuery({
    queryKey: [...upstreamKeys.changeLog, 'overview'],
    queryFn: ({ signal }) => portalApi<OverviewChange[]>(`${base}/own/log?view=overview`, { signal }),
    refetchInterval: query => followChanges(query.state.data),
  });
}

/** Every change the dashboard made, newest first. Followed every 3 s while one is being applied or undone. */
export function useChangeLog() {
  return useQuery({
    queryKey: upstreamKeys.changeLog,
    queryFn: ({ signal }) => portalApi<AppliedChange[]>(`${base}/own/log`, { signal }),
    refetchInterval: query => followChanges(query.state.data),
  });
}

/** An undo or clean-up worked out fresh, with what it would overwrite and what must be undone first. */
export function useUndoPlan(id: string | undefined) {
  return useQuery({
    queryKey: [...upstreamKeys.all, 'undo-plan', id],
    queryFn: ({ signal }) => changesApi.undoPlan(id!, signal),
    enabled: Boolean(id), retry: false, gcTime: 0, staleTime: 0,
  });
}

/** The rest of a stopped change, each step checked against a fresh read. */
export function useRetryPlan(id: string | undefined) {
  return useQuery({
    queryKey: [...upstreamKeys.all, 'retry-plan', id],
    queryFn: ({ signal }) => changesApi.retryPlan(id!, signal),
    enabled: Boolean(id), retry: false, gcTime: 0, staleTime: 0,
  });
}

/** How long each provider's balance lasts at the pace your accounts spend it. */
export function useRunway() {
  return useQuery({ queryKey: upstreamKeys.runway, queryFn: ({ signal }) => portalApi<Runway[]>(`${base}/runway`, { signal }), refetchInterval: 60_000 });
}

/**
 * The counts the section tabs and bars show on every page (urgent items,
 * models down, accounts needing a group, the change log), worked out on the
 * server from the same reports the pages read. Refreshed every minute, as
 * Health and Errors are.
 */
export function useSummary() {
  return useQuery({ queryKey: upstreamKeys.summary, queryFn: ({ signal }) => portalApi<UpstreamsSummary>(`${base}/summary`, { signal }), refetchInterval: 60_000 });
}

/** Whether each provider is worth using for what your groups sell. */
export function useVerdicts() {
  return useQuery({ queryKey: upstreamKeys.verdicts, queryFn: ({ signal }) => portalApi<ProviderVerdict[]>(`${base}/verdicts`, { signal }) });
}
