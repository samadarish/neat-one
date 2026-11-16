import { anthropicPath, claudePath, geminiPath, grokPath, minimaxPath, openAiPath, providerExtraPaths } from '@kineticrouter/brand-ui';
import type { LiveTraffic, LiveTrafficError, LiveTrafficRequest } from '@kineticrouter/portal-contract';
import { formatLatency, formatNumber } from './format';
import {
  PROVIDER_NAMES, ageOf, cacheShare, errorReason, failedAtRouter, initials, liveStats, promptTokens, providerOf, providerStats,
  type LiveStats, type ProviderId,
} from './live-traffic-model';

/*
 * Draws the Live traffic scene: API keys on the right, kineticRouter in the middle, providers on
 * the left, one thin thread per request. One engine feeds every canvas that shows it (the
 * dashboard card, the expanded dialog and the pop-out), so they never disagree.
 *
 * Movement is slowed down on purpose so each step can be followed by eye. Every figure shown
 * (first token, total time, tokens, cache share) is the request's own, read from the feed.
 */

/** Seconds of screen time per step. */
const T = { connect: 2.2, route: 1.1, dispatch: 2.2, travel: 4.6, hold: 1.1, errHold: 3.8, unzip: 2.4, ping: 3, ending: 15, link: 1.6 };
const TAU = Math.PI * 2;
const MAX_THREADS = 36;
/** On first load, finished requests this recent are replayed so the scene does not open empty. */
const REPLAY_WINDOW_MS = 30_000;
const REPLAY_LIMIT = 6;

/** The console's token colours (TokenUsageTrend), the same in both themes. */
export const TOKEN_COLORS = { input: '#3789ef', output: '#33c7a6', cacheRead: '#14b8d4', cacheCreation: '#f59e0b' } as const;
/**
 * Thread colour per provider: the provider's own logo colour where the logo has one; the three
 * single-colour logos take colours from the console's chart palette (UsageDistributionCard).
 */
export const PROVIDER_COLORS: Record<ProviderId, string | null> = {
  deepseek: '#4D6BFE', anthropic: '#D97757', gemini: '#3186FF', zhipu: '#3859FF', minimax: '#E2167E',
  openai: '#29A7C7', grok: '#A05EE8', moonshot: '#7567F8', meta: '#0866FF', other: null,
};

export type ViewKind = 'compact' | 'expanded' | 'pip';
export type Translate = (source: string) => string;

type Stage = 'connect' | 'hold' | 'route' | 'dispatch' | 'wait' | 'stream' | 'drain' | 'done' | 'failed' | 'unzip';
type Lane = { h: number | null; k: number; p: number; th: number; tk: number; tp: number; vis: [number, number] };
type Thread = {
  id: string; key: string; provider: ProviderId | null; model: string | null;
  kind: 'running' | 'request' | 'error';
  t0: number; tHub: number; tRoute0: number; tRouted: number; tArrive: number; tFirst: number; tLast: number; tDone: number; tFail: number; tEnd: number; tGone: number;
  /** A running request the gateway no longer counts; it fades if its record has not arrived by then. */
  endBy: number;
  /** When the provider of a request already out past kineticRouter became known; its far end then moves over to it. */
  link: number;
  prompt: number; read: number; write: number; out: number; share: number;
  ttftMs?: number; durationMs?: number; statusCode?: number; reason?: string; atRouter: boolean;
  emitted: number; delivered: number; pend: number; beads: Array<{ te: number; tok: number }>; beadAcc: number; rate: number;
  phase: number; waves: number; lanes: Map<number, Lane>;
};
type Node = { x: number; y: number; tx: number; ty: number; a: number; s: number; ts: number; act: number; present: boolean };
/** `virtual`: the request has left kineticRouter but no provider is known yet, so its far end points at the providers column. */
type Path = { pts: number[]; cum: Float32Array; L: number; sA: number; sC: number; hasB: boolean; virtual: boolean };
type Colors = { card: string; elevated: string; fg: string; mutedFg: string; muted: string; border: string; borderStrong: string; primary: string; success: string; danger: string; dark: boolean };

export type LiveView = {
  id: number; kind: ViewKind; canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D;
  w: number; h: number; dpr: number; fixed?: { w: number; h: number; dpr: number };
  nodes: Map<string, Node>; hub: { x: number; y: number; r: number }; provX: number; provLines: number; keyRows: Record<string, number>;
  idle: number; hover: string | null; pointer: { x: number; y: number } | null; paths: Map<string, Path>;
};

/** What the dialog's tooltip shows about the request under the pointer. */
export type ThreadDetails = {
  id: string; key: string; model: string | null; provider: ProviderId | null; status: string; code?: number; tone: 'info' | 'success' | 'danger' | 'neutral';
  prompt: number; read: number; write: number; out: number; delivered: number; share: number; ttftMs?: number; durationMs?: number;
};

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => t <= 0 ? 0 : t >= 1 ? 1 : .5 - .5 * Math.cos(Math.PI * t);
const easeOut = (t: number) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
/* The console's typeface. Kept as one spaceless, lower-case value so the translation collector does not take it for copy. */
const FONT_FAMILY = 'inter,system-ui,-apple-system,sans-serif';
const font = (weight: number, size: number) => weight + ' ' + size.toFixed(1) + 'px ' + FONT_FAMILY;
const rgbCache = new Map<string, [number, number, number]>();
function rgbOf(hex: string): [number, number, number] {
  let c = rgbCache.get(hex);
  if (!c) {
    let h = hex.trim().replace('#', '');
    if (h.length === 3) h = h.split('').map(x => x + x).join('');
    const n = parseInt(h.slice(0, 6), 16) || 0;
    c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    rgbCache.set(hex, c);
  }
  return c;
}
function rgba(hex: string, a: number): string {
  const c = rgbOf(hex);
  return `rgba(${c[0]},${c[1]},${c[2]},${clamp(a, 0, 1).toFixed(3)})`;
}
/** `from` turned `k` of the way into `to`. */
function blend(from: string, to: string, k: number, a: number): string {
  const x = rgbOf(from), y = rgbOf(to), c = (i: number) => Math.round(lerp(x[i]!, y[i]!, k));
  return `rgba(${c(0)},${c(1)},${c(2)},${clamp(a, 0, 1).toFixed(3)})`;
}
function rrect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath(); ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function fit(ctx: CanvasRenderingContext2D, s: string, max: number) {
  if (ctx.measureText(s).width <= max) return s;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > max) s = s.slice(0, -1);
  return `${s}…`;
}
function dot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) { ctx.beginPath(); ctx.arc(x, y, Math.max(.1, r), 0, TAU); ctx.fillStyle = color; ctx.fill(); }

/* Provider marks, drawn from the same path data as the console's ProviderIcon. */
type Glyph = { path: Path2D; rule: CanvasFillRule; logo: string };
let glyphs: Partial<Record<ProviderId | 'claude', Glyph>> | undefined;
function glyph(id: ProviderId | 'claude'): Glyph | undefined {
  if (!glyphs) {
    const make = (d: string | undefined, rule: CanvasFillRule, logo: string) => d ? { path: new Path2D(d), rule, logo } : undefined;
    glyphs = {
      openai: make(openAiPath, 'nonzero', 'muted'), anthropic: make(anthropicPath, 'nonzero', '#D97757'), claude: make(claudePath, 'nonzero', '#D97757'),
      grok: make(grokPath, 'evenodd', 'muted'), gemini: make(geminiPath, 'nonzero', 'gemini'), minimax: make(minimaxPath, 'nonzero', 'minimax'),
      deepseek: make(providerExtraPaths.deepseek, 'evenodd', '#4D6BFE'), zhipu: make(providerExtraPaths.zhipu, 'evenodd', '#3859FF'),
      moonshot: make(providerExtraPaths.moonshot, 'evenodd', 'muted'), meta: make(providerExtraPaths.meta, 'evenodd', '#0866FF'),
    };
  }
  return glyphs[id];
}
/** Gemini's four-colour mark, layered as ProviderColorGlyph does it. */
const GEMINI_LAYERS: Array<[number, number, number, number, string, number]> = [[7, 15.5, 11, 12, '#08B962', 1], [8, 5.5, 11.5, 11, '#F94543', 1], [3.5, 13.5, 17.5, 12, '#FABC12', .46]];

const BASE = {
  compact: { top: 4, bottom: 4, edge: 22, pad: 8, hubR: 11, provR: 7.5, keyR: 6.5, logo: 10, labels: 'none' as const, lw: .95, sway: 1, wireA: .95, headR: 1.8, beadS: .55, laneH: 2.2, laneN: 1.5, seg: 22, linger: 4, gapMin: 3, gapMax: 14, nodeLw: 1, hubLw: 1.25, markS: 14, s: .5 },
  expanded: { top: 48, bottom: 22, edge: 0, pad: 18, hubR: 30, provR: 17, keyR: 15, logo: 17, labels: 'full' as 'full' | 'short' | 'none', lw: 1.1, sway: 3.4, wireA: .9, headR: 2.5, beadS: 1, laneH: 5, laneN: 3.2, seg: 40, linger: 30, gapMin: 10, gapMax: 72, nodeLw: 1.25, hubLw: 1.75, markS: 34, s: 1 },
};
type Config = typeof BASE.expanded & { stats: number; headings: boolean };
const LABEL_W = { full: [140, 262], short: [76, 92], none: [0, 0] } as const;
/** Columns of the per-request rows beside each API key, measured from the label's left edge. */
const COL = { bar: 12, barW: 22, pct: 78, ttft: 148, out: 206, time: 262 };
const ROW = 18;

export class LiveTrafficEngine {
  private t = 0;
  private paused = false;
  private threads: Thread[] = [];
  private readonly seen = new Set<string>();
  private primed = false;
  private provOrder: ProviderId[] = [];
  private keyOrder: string[] = [];
  private readonly provLast = new Map<ProviderId, number>();
  private readonly keyLast = new Map<string, number>();
  private readonly views = new Set<LiveView>();
  private snapshot: LiveTraffic | null = null;
  private stats: LiveStats | null = null;
  private colors: Colors | null = null;
  private text: Translate = source => source;
  private nextViewId = 1;
  private reduced = false;
  private lastNow = 0;
  private frame = 0;
  private generation = 0;
  private pending = false;
  private worker: Worker | null = null;
  private workerOn = false;
  /** The pop-out's own window keeps the animation running while the dashboard tab is hidden. */
  pipWindow: Window | null = null;
  /** A video pop-out only updates while frames keep coming, so a worker clock drives it when the tab is hidden. */
  videoActive = false;

  constructor() {
    if (typeof window === 'undefined') return;
    const motion = window.matchMedia?.('(prefers-reduced-motion:reduce)');
    this.reduced = !!motion?.matches;
    motion?.addEventListener?.('change', event => { this.reduced = event.matches; });
    document.addEventListener('visibilitychange', () => { this.lastNow = performance.now(); this.kick(); });
  }

  setTranslator(text: Translate) { this.text = text; }

  /** Forgets everything, so a different account signing in never sees the last one's requests. */
  reset() {
    this.threads = []; this.seen.clear(); this.primed = false; this.provOrder = []; this.keyOrder = [];
    this.provLast.clear(); this.keyLast.clear(); this.snapshot = null; this.stats = null;
    for (const view of this.views) view.nodes.clear();
  }
  isPaused() { return this.paused; }
  setPaused(paused: boolean) { this.paused = paused; }
  latestStats() { return this.stats; }
  latestSnapshot() { return this.snapshot; }

  /** Reads the console's colour tokens; called whenever the theme changes. */
  refreshColors() {
    const cs = getComputedStyle(document.documentElement);
    const token = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
    const card = token('--card', '#0a0a0a');
    const n = parseInt(card.replace('#', '').padEnd(6, '0').slice(0, 6), 16) || 0;
    this.colors = {
      card, elevated: token('--elevated', card), fg: token('--foreground', '#e8e7df'), mutedFg: token('--muted-foreground', '#a6a69f'),
      muted: token('--muted', '#181818'), border: token('--border', '#262626'), borderStrong: token('--border-strong', '#3a3a3a'),
      primary: token('--primary', '#38b6e8'), success: token('--success', '#53d1a4'), danger: token('--danger', '#ef7070'),
      dark: (((n >> 16) & 255) * .299 + ((n >> 8) & 255) * .587 + (n & 255) * .114) < 110,
    };
  }

  addView(canvas: HTMLCanvasElement, kind: ViewKind, fixed?: { w: number; h: number; dpr: number }): LiveView | null {
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const view: LiveView = {
      id: this.nextViewId++, kind, canvas, ctx, w: 0, h: 0, dpr: 1, nodes: new Map(), hub: { x: 0, y: 0, r: 0 }, provX: 0, provLines: 3, keyRows: {},
      idle: 1, hover: null, pointer: null, paths: new Map(), ...(fixed ? { fixed } : {}),
    };
    if (fixed) { view.w = fixed.w; view.h = fixed.h; view.dpr = fixed.dpr; canvas.width = fixed.w * fixed.dpr; canvas.height = fixed.h * fixed.dpr; }
    this.views.add(view);
    if (!this.colors) this.refreshColors();
    this.kick();
    return view;
  }

  removeView(view: LiveView | null) {
    if (!view) return;
    this.views.delete(view);
    for (const thread of this.threads) thread.lanes.delete(view.id);
  }

  /** Draws one frame immediately, for a canvas that is about to be captured. */
  paint(view: LiveView) { if (this.colors) this.drawScene(view, 0); }

  /* ---------- Feed ---------- */

  ingest(snapshot: LiveTraffic) {
    this.snapshot = snapshot;
    this.stats = liveStats(snapshot);
    const t = this.t;
    type Finished = { kind: 'request'; id: string; data: LiveTrafficRequest } | { kind: 'error'; id: string; data: LiveTrafficError };
    let fresh: Finished[] = [
      ...snapshot.requests.map(data => ({ kind: 'request' as const, id: `r:${data.id}`, data })),
      ...(snapshot.errors ?? []).map(data => ({ kind: 'error' as const, id: `e:${data.id}`, data })),
    ].filter(item => !this.seen.has(item.id));
    for (const item of fresh) this.seen.add(item.id);
    if (this.seen.size > 600) for (const id of [...this.seen].slice(0, this.seen.size - 600)) this.seen.delete(id);
    if (!this.primed) {
      // History is not replayed, except the last few seconds so the scene does not open empty.
      this.primed = true;
      fresh = fresh.filter(item => ageOf(item.data.createdAt, snapshot) <= REPLAY_WINDOW_MS)
        .sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt)).slice(0, REPLAY_LIMIT);
    }
    fresh.sort((a, b) => Date.parse(a.data.createdAt) - Date.parse(b.data.createdAt));
    // Space the newcomers out the way they really arrived, squeezed into the time until the next update.
    const times = fresh.map(item => Date.parse(item.data.createdAt)).filter(Number.isFinite);
    const first = times.length ? Math.min(...times) : 0, span = times.length ? Math.max(...times) - first : 0;
    const window = Math.max(.5, snapshot.pollMs / 1000 * .8);
    fresh.forEach((item, index) => {
      const created = Date.parse(item.data.createdAt);
      const offset = span > 0 && Number.isFinite(created) ? ((created - first) / span) * window : index * .35;
      const start = t + offset;
      const keyName = item.data.apiKeyName;
      // A request kineticRouter turned away never ran, so it cannot be one of the running threads.
      const waiting = item.kind === 'error' && failedAtRouter(item.data) ? undefined
        : this.threads.filter(thread => thread.kind === 'running' && thread.key === keyName && thread.tEnd === Infinity)
          .sort((a, b) => (a.endBy === Infinity ? 1 : 0) - (b.endBy === Infinity ? 1 : 0) || a.t0 - b.t0)[0];
      if (waiting) this.resolve(waiting, item, start);
      else if (this.threads.length < MAX_THREADS) {
        const thread = this.spawn(keyName, start);
        this.resolve(thread, item, thread.tHub);
      }
    });
    // Running requests the gateway reports, with a thread each until their records arrive.
    const running = new Map(snapshot.keys.map(key => [key.name, key.running]));
    const names = new Set([...running.keys(), ...this.threads.filter(thread => thread.kind === 'running').map(thread => thread.key)]);
    for (const name of names) {
      const open = this.threads.filter(thread => thread.kind === 'running' && thread.key === name && thread.endBy === Infinity && thread.tEnd === Infinity)
        .sort((a, b) => a.t0 - b.t0);
      const want = running.get(name) ?? 0;
      for (let i = open.length; i < want && this.threads.length < MAX_THREADS; i++) this.spawn(name, t + (i - open.length) * .4, true);
      for (const thread of open.slice(0, Math.max(0, open.length - want))) thread.endBy = t + T.ending;
    }
  }

  /**
   * A new thread from an API key. A running request (`forward`) passes straight through kineticRouter
   * towards the providers. The gateway says a request is running, not which provider it is at or
   * how far it has got, so no provider is named: the thread ends in a dashed line pointing at the
   * providers, waits there for the account's usual time to first token and is then drawn streaming
   * back to its key. When its record arrives it moves over to the provider that served it.
   */
  private spawn(key: string, start: number, forward = false): Thread {
    const tHub = start + T.connect;
    const tRoute0 = forward ? tHub : Infinity, tRouted = tRoute0 + T.route, tArrive = tRouted + T.dispatch;
    const tFirst = forward ? Math.max(tArrive + .6, start + clamp((this.stats?.firstTokenMs ?? 1500) / 1000, .5, 20)) : Infinity;
    const thread: Thread = {
      id: `t${Math.random().toString(36).slice(2)}`, key, provider: null, model: null, kind: 'running',
      t0: start, tHub, tRoute0, tRouted, tArrive, tFirst, tLast: Infinity, tDone: Infinity, tFail: Infinity, tEnd: Infinity, tGone: Infinity,
      endBy: Infinity, link: -Infinity, prompt: 0, read: 0, write: 0, out: 0, share: 0, atRouter: false,
      emitted: 0, delivered: 0, pend: 0, beads: [], beadAcc: 0, rate: 0, phase: rnd(0, TAU), waves: rnd(.7, 1.3), lanes: new Map(),
    };
    this.threads.push(thread);
    if (!this.keyOrder.includes(key)) this.keyOrder.push(key);
    this.keyLast.set(key, this.t);
    return thread;
  }

  private resolve(thread: Thread, item: { kind: 'request'; data: LiveTrafficRequest } | { kind: 'error'; data: LiveTrafficError }, start: number) {
    const provider = providerOf(item.data.model);
    const atRouter = item.kind === 'error' && failedAtRouter(item.data);
    // A running thread carries on from where it is: once out past kineticRouter, its far end moves
    // over to the provider the record names. Only a thread the router itself turned away starts again.
    const forwarded = thread.kind === 'running' && thread.tRoute0 !== Infinity && !atRouter;
    if (forwarded && this.t >= thread.tRoute0) thread.link = this.t;
    thread.kind = item.kind;
    thread.model = item.data.model;
    thread.provider = provider;
    thread.endBy = Infinity;
    if (!forwarded) {
      thread.tRoute0 = Math.max(start, thread.tHub);
      thread.tRouted = thread.tRoute0 + T.route;
      thread.tArrive = thread.tRouted + T.dispatch;
      // Whatever was drawn flowing along the old route goes with it.
      thread.beads = []; thread.beadAcc = 0;
    }
    const reached = Math.max(start, thread.tArrive, thread.link + T.link);
    if (item.kind === 'error') {
      // A failed request delivers nothing: no stream, and nothing left on its way to the key.
      thread.tFirst = Infinity; thread.tLast = Infinity; thread.beads = [];
      thread.statusCode = item.data.statusCode;
      thread.reason = errorReason(item.data);
      thread.atRouter = atRouter;
      if (atRouter) thread.tArrive = Infinity;
      thread.tFail = atRouter ? thread.tRoute0 + .5 : reached + .9;
      thread.tEnd = thread.tFail + T.errHold;
    } else {
      const data = item.data;
      thread.prompt = promptTokens(data); thread.read = data.cacheReadTokens; thread.write = data.cacheCreationTokens; thread.out = data.outputTokens; thread.share = cacheShare(data);
      if (data.firstTokenMs !== undefined) thread.ttftMs = data.firstTokenMs;
      if (data.durationMs !== undefined) thread.durationMs = data.durationMs;
      const wait = forwarded ? .3 : clamp((data.firstTokenMs ?? 800) / 1000, .5, 2.5);
      const generate = clamp(((data.durationMs ?? 0) - (data.firstTokenMs ?? 0)) / 1000, 1.6, 5);
      // A running request already drawn streaming carries straight on, without waiting again:
      // its real tokens follow the dots already on their way to the key.
      const streaming = forwarded && thread.tFirst <= this.t;
      if (!streaming) thread.tFirst = reached + wait;
      thread.tLast = Math.max(thread.tFirst, start) + generate;
      thread.rate = thread.out / generate;
      thread.tDone = thread.tLast + T.travel;
      thread.tEnd = thread.tDone + T.hold;
    }
    thread.tGone = thread.tEnd + T.unzip;
  }

  private stageOf(r: Thread, t: number): [Stage, number] {
    if (t < r.tHub) return ['connect', (t - r.t0) / T.connect];
    if (t >= r.tEnd) return ['unzip', clamp((t - r.tEnd) / T.unzip, 0, 1)];
    if (r.kind === 'error' && t >= r.tFail) return ['failed', 0];
    if (t < r.tRoute0) return ['hold', 0];
    if (t < r.tRouted) return ['route', (t - r.tRoute0) / T.route];
    if (r.atRouter) return ['route', 1];
    if (t < r.tArrive) return ['dispatch', (t - r.tRouted) / T.dispatch];
    if (t < r.tFirst) return ['wait', 0];
    if (t < r.tLast) return ['stream', 0];
    if (t < r.tDone) return ['drain', 0];
    return ['done', 0];
  }

  /** How far a thread has moved over to the provider its record named: 1 once there, or when it was known from the start. */
  private linkOf(r: Thread, t: number) {
    return this.reduced || r.link === -Infinity ? 1 : ease((t - r.link) / T.link);
  }

  /** The request under the pointer in a view, for the dialog's tooltip. */
  details(view: LiveView): ThreadDetails | null {
    const r = view.hover ? this.threads.find(thread => thread.id === view.hover) : undefined;
    if (!r) return null;
    const [stage] = this.stageOf(r, this.t);
    const [status, tone] = this.statusOf(r, stage);
    const failed = r.kind === 'error' && this.t >= r.tFail && r.statusCode !== undefined;
    return {
      id: r.id, key: r.key, model: r.model, provider: r.provider, status, tone, prompt: r.prompt, read: r.read, write: r.write, out: r.out, delivered: Math.round(r.delivered), share: r.share,
      ...(failed ? { code: r.statusCode } : {}),
      ...(r.ttftMs === undefined ? {} : { ttftMs: r.ttftMs }), ...(r.durationMs === undefined ? {} : { durationMs: r.durationMs }),
    };
  }

  private statusOf(r: Thread, stage: Stage): [string, ThreadDetails['tone']] {
    if (r.kind === 'error' && this.t >= r.tFail) return [r.reason ?? 'Rejected', 'danger'];
    if (r.kind === 'running') return ['Running', 'neutral'];
    if (stage === 'connect' || stage === 'route' || stage === 'dispatch' || stage === 'hold') return ['Sending', 'neutral'];
    if (stage === 'wait') return ['Waiting for first token', 'neutral'];
    if (stage === 'stream' || stage === 'drain') return ['Streaming', 'info'];
    return ['Completed', 'success'];
  }

  /* ---------- Clock ---------- */

  kick() { this.generation++; this.pending = false; this.schedule(); }

  private schedule() {
    if (this.pending || !this.views.size || typeof window === 'undefined') { if (!this.views.size) this.setWorker(false); return; }
    const generation = this.generation;
    const run = () => { if (generation !== this.generation) return; this.pending = false; this.frameAt(performance.now()); };
    if (!document.hidden) { this.pending = true; this.setWorker(false); this.frame = requestAnimationFrame(run); }
    else if (this.pipWindow && !this.pipWindow.closed) { this.pending = true; this.setWorker(false); this.pipWindow.requestAnimationFrame(run); }
    else if (this.videoActive) { this.pending = true; this.workerTick = run; this.setWorker(true); if (!this.worker) window.setTimeout(run, 33); }
    else this.setWorker(false);
  }

  private workerTick: (() => void) | null = null;
  private setWorker(on: boolean) {
    if (on === this.workerOn) return;
    this.workerOn = on;
    if (!this.worker && on) {
      try {
        const source = 'let id=0;onmessage=e=>{clearInterval(id);if(e.data)id=setInterval(()=>postMessage(1),e.data)}';
        this.worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
        this.worker.onmessage = () => { const tick = this.workerTick; this.workerTick = null; tick?.(); };
      } catch { this.worker = null; }
    }
    this.worker?.postMessage(on ? 33 : 0);
  }

  stop() { cancelAnimationFrame(this.frame); this.generation++; this.pending = false; this.setWorker(false); }

  private frameAt(now: number) {
    const dt = this.lastNow ? Math.min(.1, Math.max(0, (now - this.lastNow) / 1000)) : 0;
    this.lastNow = now;
    this.step(dt);
    if (this.colors) for (const view of this.views) if (this.size(view)) this.drawScene(view, dt);
    this.schedule();
  }

  private size(view: LiveView) {
    if (view.fixed) return true;
    const w = view.canvas.clientWidth, h = view.canvas.clientHeight;
    if (!w || !h) return false;
    const dpr = Math.min(2, (view.canvas.ownerDocument.defaultView ?? window).devicePixelRatio || 1);
    if (w !== view.w || h !== view.h || dpr !== view.dpr) { view.w = w; view.h = h; view.dpr = dpr; view.canvas.width = Math.round(w * dpr); view.canvas.height = Math.round(h * dpr); }
    return true;
  }

  private step(dt: number) {
    if (this.paused) return;
    const t0 = this.t; this.t += dt; const t = this.t;
    for (const r of this.threads) {
      if (r.kind === 'running' && r.endBy <= t && r.tEnd === Infinity) { r.tEnd = t; r.tGone = t + T.unzip; }
      if (t < r.tGone) this.keyLast.set(r.key, t);
      if (r.provider && !r.atRouter && t >= r.tRoute0 - .05 && t < r.tGone) {
        if (!this.provOrder.includes(r.provider)) this.provOrder.push(r.provider);
        this.provLast.set(r.provider, t);
      }
      // Tokens leave the provider in chunks while it streams; each chunk is a bead on the thread.
      // A running request's beads carry no count (it is not known yet), so the figure at the key stays put.
      const a = Math.max(t0, r.tFirst), b = Math.min(t, r.tLast, r.tEnd);
      if (b > a && Number.isFinite(a)) {
        const n = Math.min((b - a) * r.rate, r.out - r.emitted);
        r.emitted += n; r.pend += n;
        const beadRate = clamp(r.rate / 14, 2, 8);
        r.beadAcc += (b - a) * beadRate;
        const k = Math.floor(r.beadAcc);
        if (k > 0) { r.beadAcc -= k; for (let i = 0; i < k; i++) r.beads.push({ te: b, tok: r.pend / k }); r.pend = 0; }
      }
      if (t0 < r.tLast && t >= r.tLast && r.pend > 0) { r.beads.push({ te: r.tLast, tok: r.pend }); r.pend = 0; }
      // The figure beside the key only moves when a bead arrives there.
      while (r.beads.length && t - r.beads[0]!.te >= T.travel) r.delivered = Math.min(r.out, r.delivered + r.beads.shift()!.tok);
      if (t0 < r.tDone && t >= r.tDone) r.delivered = r.out;
    }
    this.threads = this.threads.filter(r => t < r.tGone);
  }

  /* ---------- Layout ---------- */

  private config(view: LiveView): Config {
    if (view.kind === 'compact') return { ...BASE.compact, labels: 'none', stats: 0, headings: false } as unknown as Config;
    const b = BASE.expanded, pip = view.kind === 'pip', W = view.w, H = view.h;
    const stats = pip ? 54 : 0;
    const s = pip ? clamp(Math.min(W / 480, (H - stats) / 220), .62, 1.1) : clamp(Math.min(W / 920, H / 440), .72, 1);
    const labels = pip ? (W >= 600 ? 'short' : 'none') : W >= 800 ? 'full' : W >= 460 ? 'short' : 'none';
    return {
      ...b, s, labels, stats, sway: b.sway * s, hubR: b.hubR * s, provR: b.provR * s, keyR: b.keyR * s, logo: b.logo * s, markS: b.markS * s,
      laneH: b.laneH * s, laneN: b.laneN * s, headR: b.headR * Math.max(.8, s), beadS: Math.max(.7, s),
      headings: !pip && labels !== 'none', top: pip ? stats + 14 : labels !== 'none' ? 48 : 20, bottom: pip ? 12 : 22, linger: pip ? 20 : 30, pad: pip ? 14 : 18,
    };
  }

  private layout(view: LiveView, K: Config, rdt: number) {
    const W = view.w, H = view.h, t = this.t;
    const a0 = K.top, a1 = H - K.bottom, lab = K.labels, gapL = lab !== 'none' ? 10 : 0, [lwP, lwK] = LABEL_W[lab];
    const provX = K.edge || K.pad + lwP + gapL + K.provR;
    const keyX = K.edge ? W - K.edge : W - K.pad - lwK - gapL - K.keyR;
    view.hub = { x: Math.round((provX + keyX) / 2), y: (a0 + a1) / 2 - (lab === 'full' ? 10 : lab === 'short' ? 6 : 0), r: K.hubR };
    view.provX = provX;
    const k = this.reduced ? 1 : 1 - Math.exp(-rdt * 3), ka = this.reduced ? 1 : 1 - Math.exp(-rdt * 2.2);
    for (const node of view.nodes.values()) node.present = false;
    const live = (id: string) => this.threads.some(r => r.key === id);
    const provLive = (id: ProviderId) => this.threads.some(r => r.provider === id && !r.atRouter && t >= r.tRoute0 - .05);
    const provIds = this.provOrder.filter(id => provLive(id) || t - (this.provLast.get(id) ?? -1e9) < K.linger);
    const keyIds = this.keyOrder.filter(id => live(id) || t - (this.keyLast.get(id) ?? -1e9) < K.linger);
    // Fit labels to the space: providers drop lines, keys share a budget of request rows.
    const avail = a1 - a0, PH = [0, 28, 42, 58];
    view.provLines = 3;
    if (lab === 'full') while (view.provLines > 1 && provIds.length * PH[view.provLines]! + Math.max(0, provIds.length - 1) * K.gapMin > avail) view.provLines--;
    view.keyRows = {};
    if (lab === 'full') {
      let budget = Math.max(0, Math.floor((avail - keyIds.length * 30 - Math.max(0, keyIds.length - 1) * K.gapMin) / ROW));
      const want = (id: string) => { const c = this.threads.filter(r => r.key === id).length; return c > 3 ? 4 : c; };
      for (const id of keyIds) view.keyRows[id] = 0;
      for (let more = true; budget > 0 && more;) {
        more = false;
        for (const id of keyIds) if (budget > 0 && (view.keyRows[id] ?? 0) < want(id)) { view.keyRows[id] = (view.keyRows[id] ?? 0) + 1; budget--; more = true; }
      }
    }
    this.place(view, K, 'p', provIds, () => lab === 'full' ? PH[view.provLines]! : K.provR * 2 + 8, () => .5, provX, a0, a1);
    this.place(view, K, 'k', keyIds, id => lab === 'full' ? 30 + (view.keyRows[id] ?? 0) * ROW : K.keyR * 2 + 8, (_id, h) => lab === 'full' ? 13 / h : .5, keyX, a0, a1);
    for (const [key, node] of view.nodes) {
      node.x += (node.tx - node.x) * k; node.y += (node.ty - node.y) * k; node.s += (node.ts - node.s) * k;
      node.a += ((node.present ? 1 : 0) - node.a) * ka;
      if (!node.present && node.a < .02) view.nodes.delete(key);
    }
    // One lane per request, fanned out where threads meet.
    const N = this.threads.length, sp = N > 1 ? Math.min(K.laneH, view.hub.r * 1.3 / (N - 1)) : 0;
    const byKey = new Map<string, Thread[]>(), byProv = new Map<string, Thread[]>();
    this.threads.forEach((r, i) => {
      byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
      if (r.provider && !r.atRouter) byProv.set(r.provider, [...(byProv.get(r.provider) ?? []), r]);
      let lane = r.lanes.get(view.id);
      if (!lane) { lane = { h: null, k: 0, p: 0, th: 0, tk: 0, tp: 0, vis: [0, 0] }; r.lanes.set(view.id, lane); }
      lane.th = (i - (N - 1) / 2) * sp;
    });
    const fan = (lists: Map<string, Thread[]>, R: number, field: 'tk' | 'tp') => {
      for (const list of lists.values()) {
        const m = list.length, s = m > 1 ? Math.min(K.laneN, R * 1.2 / (m - 1)) : 0;
        list.forEach((r, j) => { const lane = r.lanes.get(view.id); if (lane) lane[field] = (j - (m - 1) / 2) * s; });
      }
    };
    fan(byKey, K.keyR, 'tk'); fan(byProv, K.provR, 'tp');
    for (const r of this.threads) {
      const lane = r.lanes.get(view.id)!;
      if (lane.h === null) { lane.h = lane.th; lane.k = lane.tk; lane.p = lane.tp; }
      else { lane.h += (lane.th - lane.h) * k; lane.k += (lane.tk - lane.k) * k; lane.p += (lane.tp - lane.p) * k; }
    }
  }

  private place(view: LiveView, K: Config, prefix: string, ids: string[], hFn: (id: string) => number, fracFn: (id: string, h: number) => number, x: number, a0: number, a1: number) {
    if (!ids.length) return;
    const hs = ids.map(hFn), sum = hs.reduce((a, b) => a + b, 0), avail = a1 - a0;
    const gap = ids.length > 1 ? clamp((avail - sum) / (ids.length - 1), K.gapMin, K.gapMax) : 0;
    const total = sum + gap * (ids.length - 1), sc = total > avail ? avail / total : 1;
    let y = a0 + (avail - total * sc) / 2;
    ids.forEach((id, i) => {
      const h = hs[i]! * sc, ty = y + h * fracFn(id, hs[i]!);
      y += h + gap * sc;
      const key = `${prefix}:${id}`;
      let node = view.nodes.get(key);
      if (!node) { node = { x: x + (prefix === 'p' ? -16 : 16), y: ty, tx: x, ty, a: 0, s: Math.min(1, sc), ts: 1, act: 0, present: true }; view.nodes.set(key, node); }
      node.tx = x; node.ty = ty; node.ts = Math.max(.55, Math.min(1, sc * 1.15)); node.present = true;
    });
  }

  /* ---------- Threads ---------- */

  private buildPath(view: LiveView, K: Config, r: Thread): Path | null {
    const kn = view.nodes.get(`k:${r.key}`); if (!kn) return null;
    const hub = view.hub, lane = r.lanes.get(view.id)!, N = K.seg, pts: number[] = [];
    const ax = kn.x - K.keyR * kn.s - 1.5, ay = kn.y + lane.k;
    const hy = hub.y + clamp(lane.h ?? 0, -hub.r * .7, hub.r * .7), hxR = hub.x + hub.r + 1, hxL = hub.x - hub.r - 1;
    const [stage, k] = this.stageOf(r, this.t), tt = this.t * .55;
    // Slack while a thread is drawn out, taut once connected, loose again as it lets go.
    const slack = (drawing: Stage) => this.reduced ? 0 : K.sway * (stage === drawing ? 1 + 2.4 * (1 - ease(k)) : stage === 'unzip' ? 1 + 2.2 * k : 1);
    const dA = (ax - hxR) * .5;
    cubic(pts, ax, ay, ax - dA, ay, hxR + dA, hy, hxR, hy, N, true);
    sway(pts, 0, N, slack('connect'), r.phase, r.waves, tt);
    pts.push(hxL, hy);
    const pn = r.provider ? view.nodes.get(`p:${r.provider}`) : undefined;
    const routed = !r.atRouter && r.tRoute0 !== Infinity;
    const virtual = routed && !pn && r.kind === 'running';
    const hasB = routed && (!!pn || virtual);
    if (hasB) {
      // With no provider known the far end points at the providers column; once one is, it moves over to it.
      const vx = lerp(hxL, view.provX, .6), e = pn ? this.linkOf(r, this.t) : 0;
      const bx = pn ? lerp(vx, pn.x + K.provR * pn.s + 1.5, e) : vx, by = pn ? lerp(hy, pn.y + lane.p, e) : hy, dB = (hxL - bx) * .5;
      cubic(pts, hxL, hy, hxL - dB, hy, bx + dB, by, bx, by, N, false);
      sway(pts, N + 1, N, slack('dispatch'), r.phase + 1.7, r.waves * 1.15, -tt * .8);
    }
    const cnt = pts.length / 2, cum = new Float32Array(cnt);
    let L = 0;
    for (let i = 1; i < cnt; i++) { L += Math.hypot(pts[2 * i]! - pts[2 * i - 2]!, pts[2 * i + 1]! - pts[2 * i - 1]!); cum[i] = L; }
    L = L || 1;
    return { pts, cum, L, sA: cum[N]! / L, sC: hasB ? cum[N + 1]! / L : 1, hasB, virtual };
  }

  private drawThread(view: LiveView, K: Config, r: Thread, P: Path, dim: number, focused: boolean) {
    const C = this.colors!, ctx = view.ctx, t = this.t, [stage, k] = this.stageOf(r, t), RM = this.reduced;
    const atRouter = r.atRouter || !P.hasB, end = r.atRouter ? P.sA : P.hasB ? 1 : P.sA;
    let s0 = 0, s1 = end, alpha = 1;
    if (stage === 'connect') s1 = P.sA * (RM ? 1 : ease(k));
    else if (stage === 'hold' || stage === 'route') s1 = P.sA;
    else if (stage === 'dispatch') s1 = RM ? 1 : P.sC + (1 - P.sC) * ease(k);
    else if (stage === 'unzip') { s0 = end * (RM ? 0 : ease(k)); alpha = 1 - k; }
    r.lanes.get(view.id)!.vis = [s0, s1];
    const pc = (r.provider && PROVIDER_COLORS[r.provider]) || C.mutedFg;
    // A thread that set off before its provider was known takes on the provider's colour as it moves over.
    const e = this.linkOf(r, t), tint = (a: number) => e < 1 ? blend(C.mutedFg, pc, e, a) : rgba(pc, a);
    const sw = (r.atRouter || stage === 'connect' || stage === 'hold' || !r.provider ? 0 : stage === 'route' ? (RM ? 1 : ease(k)) : 1) * e;
    const lw = K.lw * (focused ? 1.7 : 1), A = K.wireA * dim * alpha;
    ctx.lineCap = 'round';
    const seg = (color: string, b0: number, b1: number, a: number) => {
      b0 = Math.max(b0, s0); b1 = Math.min(b1, s1);
      if (b1 - b0 < 1e-4) return;
      ctx.lineWidth = lw; ctx.strokeStyle = rgba(color, a); strokeRange(ctx, P, b0, b1);
    };
    const split = P.sA * (1 - sw);
    if (sw < 1) seg(C.mutedFg, 0, split, A * .85);
    if (sw > 0 && (e >= 1 || !P.hasB)) seg(pc, split, 1, A * .8);
    else if (sw > 0) { seg(pc, split, P.sC, A * .8); seg(pc, P.sC, 1, A * .8 * e); }
    // No provider known yet: the far half is dashed and points at the providers, never ending at the router.
    // It fades into the provider's solid line as the thread moves over to it.
    if (P.virtual || (P.hasB && e < 1)) { ctx.setLineDash([3, 5]); seg(C.mutedFg, P.sC, 1, A * .7 * (P.virtual ? 1 : 1 - e)); ctx.setLineDash([]); }
    if (r.kind === 'error' && t >= r.tFail) {
      const kE = RM ? 1 : easeOut((t - r.tFail) / 1.5), sf = atRouter ? P.sA : 1;
      seg(C.danger, sf * (1 - kE), sf, Math.min(1, A * 1.1));
    }
    if (RM) return;
    const sc = K.beadS;
    if (stage === 'connect' || stage === 'dispatch') {
      // The request going up: a short string of beads led by the thread's tip, longer for bigger prompts.
      const n = clamp(Math.round(Math.log2(Math.max(1, r.prompt || 2000) / 2000)) + 2, 2, 7), gap = 9 * sc / P.L;
      const lo = stage === 'connect' ? 0 : P.sC;
      for (let i = n - 1; i >= 0; i--) {
        const s = s1 - i * gap; if (s < lo) continue;
        const [x, y] = at(P, s);
        dot(ctx, x, y, (i ? 1.5 : 2.3) * sc, rgba(C.fg, (i ? .5 : 1) * dim));
      }
    }
    if (stage === 'hold' || (stage === 'wait' && P.hasB)) {
      // Waiting: a bead goes back and forth, like a modem handshake. Before the provider is known it rides the key's side.
      const ph = (t - (stage === 'hold' ? r.tHub : r.tArrive)) / T.ping;
      const [from, to] = stage === 'hold' ? [0, P.sA] : [P.sC, 1];
      const s = from + (to - from) * (.5 - .5 * Math.cos(TAU * ph));
      const [x, y] = at(P, s);
      dot(ctx, x, y, 2.1 * sc, stage === 'hold' ? rgba(C.fg, dim * .75) : tint(dim));
    }
    for (const bead of r.beads) {
      const s = 1 - (t - bead.te) / T.travel;
      if (s < s0 || s > 1) continue;
      const [x, y] = at(P, s);
      dot(ctx, x, y, clamp(1.2 + bead.tok * .07, 1.3, 2.8) * sc, tint(dim * Math.max(alpha, .6)));
    }
  }

  /* ---------- Scene ---------- */

  private drawScene(view: LiveView, rdt: number) {
    const C = this.colors!, ctx = view.ctx, W = view.w, H = view.h, K = this.config(view);
    const background = view.kind === 'compact' ? C.card : C.elevated;
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    ctx.fillStyle = background; ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'alphabetic';
    this.layout(view, K, rdt);
    const hub = view.hub;
    view.idle = lerp(view.idle, this.threads.length ? 0 : 1, this.reduced ? 1 : 1 - Math.exp(-rdt * 3));
    if (K.stats) this.drawPipStats(view);
    if (K.headings) this.drawHeadings(view, K);
    if (view.idle > .02) {
      const x0 = K.edge ? 10 : K.pad + (K.labels === 'none' ? 0 : 40), x1 = W - x0;
      ctx.save(); ctx.setLineDash([2, 5]); ctx.strokeStyle = rgba(C.mutedFg, .35 * view.idle); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x0, hub.y); ctx.lineTo(hub.x - hub.r - 6, hub.y); ctx.moveTo(hub.x + hub.r + 6, hub.y); ctx.lineTo(x1, hub.y); ctx.stroke();
      ctx.restore();
    }
    const paths = new Map<string, Path>();
    for (const r of this.threads) { const P = this.buildPath(view, K, r); if (P) paths.set(r.id, P); }
    view.paths = paths;
    if (view.pointer) {
      let best: string | null = null, bd = 8;
      for (const [id, P] of paths) {
        const vis = this.threads.find(r => r.id === id)?.lanes.get(view.id)?.vis ?? [0, 1];
        const d = distanceTo(P, view.pointer.x, view.pointer.y, vis[0], vis[1]);
        if (d < bd) { bd = d; best = id; }
      }
      view.hover = best; view.canvas.style.cursor = best ? 'pointer' : '';
    } else view.hover = null;
    const focus = view.hover;
    for (const r of this.threads) if (r.id !== focus && paths.has(r.id)) this.drawThread(view, K, r, paths.get(r.id)!, focus ? .2 : 1, false);
    if (focus) { const r = this.threads.find(x => x.id === focus); if (r) this.drawThread(view, K, r, paths.get(focus)!, 1, true); }
    this.drawProviders(view, K, rdt, background);
    this.drawKeys(view, K, background);
    this.drawHub(view, K, background);
    this.drawFailures(view, K, background);
    if (K.labels !== 'none' && view.idle > .02) {
      ctx.font = font(400, 12); ctx.fillStyle = rgba(C.mutedFg, view.idle); ctx.textAlign = 'center';
      ctx.fillText(this.text('Waiting for requests'), hub.x, hub.y + hub.r + (K.labels === 'full' ? 52 : 38));
    }
  }

  private drawHeadings(view: LiveView, K: Config) {
    const C = this.colors!, ctx = view.ctx, W = view.w, y = 28;
    ctx.font = font(500, 12); ctx.fillStyle = C.mutedFg;
    ctx.textAlign = 'left'; ctx.fillText(this.text('Provider'), K.pad, y);
    if (K.labels !== 'full') { ctx.textAlign = 'right'; ctx.fillText(this.text('API key'), W - K.pad, y); return; }
    const lx = W - K.pad - LABEL_W.full[1];
    ctx.textAlign = 'right';
    ctx.fillText(this.text('Cache'), lx + COL.pct, y);
    ctx.fillText(this.text('First token'), lx + COL.ttft, y);
    ctx.fillText(this.text('Output'), lx + COL.out, y);
    ctx.fillText(this.text('Time'), lx + COL.time, y);
    ctx.fillStyle = C.border; ctx.fillRect(lx, y + 8, LABEL_W.full[1], 1);
  }

  /** The pop-out's header: the four figures to keep an eye on, then cache when the window is wide enough. */
  private drawPipStats(view: LiveView) {
    const C = this.colors!, ctx = view.ctx, W = view.w, h = 54, s = this.stats;
    const cells: Array<[string, string]> = [
      [this.text('Concurrent'), s ? formatNumber(s.concurrent) : '—'],
      [this.text('First token'), s?.firstTokenMs == null ? '—' : formatLatency(s.firstTokenMs)],
      [this.text('Latency'), s?.latencyMs == null ? '—' : formatLatency(s.latencyMs)],
      [this.text('Output'), s ? `${formatNumber(Math.round(s.outputPerSecond))} tok/s` : '—'],
    ];
    if (W >= 560) cells.push([this.text('Cache hit'), s?.cacheHitRate == null ? '—' : `${s.cacheHitRate.toFixed(1)}%`]);
    const cw = W / cells.length;
    cells.forEach(([label, value], i) => {
      const x = i * cw + 12;
      ctx.textAlign = 'left';
      ctx.font = font(500, 12); ctx.fillStyle = C.mutedFg; ctx.fillText(fit(ctx, label, cw - 18), x, 21);
      ctx.font = font(600, W < 420 ? 14 : 16); ctx.fillStyle = C.fg; ctx.fillText(fit(ctx, value, cw - 18), x, 42);
      if (i) { ctx.fillStyle = C.border; ctx.fillRect(Math.round(i * cw), 10, 1, h - 20); }
    });
    ctx.fillStyle = C.border; ctx.fillRect(0, h, W, 1);
  }

  private nodeBox(ctx: CanvasRenderingContext2D, x: number, y: number, R: number, fill: string, stroke: string, lw: number) {
    rrect(ctx, x - R, y - R, 2 * R, 2 * R, Math.max(2, R * .42));
    ctx.fillStyle = fill; ctx.fill();
    ctx.lineWidth = lw; ctx.strokeStyle = stroke; ctx.stroke();
  }

  /** A count in the console's badge style: 12px, a quiet border, 4px corners. */
  private countTag(ctx: CanvasRenderingContext2D, x: number, y: number, n: number, align: 'left' | 'right', background: string) {
    const C = this.colors!, s = formatNumber(n);
    ctx.font = font(500, 12);
    const w = ctx.measureText(s).width + 12, px = align === 'right' ? x - w : x;
    rrect(ctx, px, y - 13, w, 18, 4);
    ctx.fillStyle = background; ctx.fill();
    ctx.lineWidth = 1; ctx.strokeStyle = C.border; ctx.stroke();
    ctx.fillStyle = C.fg; ctx.textAlign = 'center'; ctx.fillText(s, px + w / 2, y);
    return w;
  }

  private drawGlyph(ctx: CanvasRenderingContext2D, id: ProviderId, x: number, y: number, size: number) {
    const C = this.colors!, g = glyph(id);
    if (!g) {
      ctx.font = font(600, size * .8); ctx.fillStyle = C.mutedFg; ctx.textAlign = 'center'; ctx.fillText('?', x, y + size * .28);
      return;
    }
    ctx.save(); ctx.translate(x - size / 2, y - size / 2); ctx.scale(size / 24, size / 24);
    if (g.logo === 'gemini') {
      ctx.fillStyle = '#3186FF'; ctx.fill(g.path, g.rule);
      for (const [x1, y1, x2, y2, col, end] of GEMINI_LAYERS) { const gradient = ctx.createLinearGradient(x1, y1, x2, y2); gradient.addColorStop(0, col); gradient.addColorStop(end, rgba(col, 0)); ctx.fillStyle = gradient; ctx.fill(g.path, g.rule); }
    } else if (g.logo === 'minimax') {
      const gradient = ctx.createLinearGradient(0, 12, 24, 12); gradient.addColorStop(0, '#E2167E'); gradient.addColorStop(1, '#FE603C'); ctx.fillStyle = gradient; ctx.fill(g.path, g.rule);
    } else { ctx.fillStyle = g.logo === 'muted' ? C.mutedFg : g.logo; ctx.fill(g.path, g.rule); }
    ctx.restore();
  }

  private drawProviders(view: LiveView, K: Config, rdt: number, background: string) {
    const C = this.colors!, ctx = view.ctx, snapshot = this.snapshot;
    for (const [key, n] of view.nodes) {
      if (!key.startsWith('p:')) continue;
      const id = key.slice(2) as ProviderId, pc = PROVIDER_COLORS[id] ?? C.mutedFg, R = K.provR * n.s;
      const active = this.threads.filter(r => r.provider === id && !r.atRouter && this.t >= r.tRoute0 && this.t < (r.kind === 'error' ? r.tFail : r.tDone)).length;
      n.act = lerp(n.act, active ? 1 : 0, this.reduced ? 1 : 1 - Math.exp(-rdt * 3));
      ctx.globalAlpha = n.a;
      this.nodeBox(ctx, n.x, n.y, R, background, rgba(pc, .3 + .45 * n.act), K.nodeLw);
      this.drawGlyph(ctx, id, n.x, n.y, K.logo * n.s);
      if (K.labels !== 'none') {
        const lx = n.x - R - 10, lines = K.labels === 'full' ? view.provLines : 1;
        const yName = lines === 3 ? n.y - 10 : lines === 2 ? n.y - 3 : n.y + 4;
        ctx.textAlign = 'right'; ctx.font = font(600, 12); ctx.fillStyle = C.fg;
        const name = this.text(PROVIDER_NAMES[id]);
        ctx.fillText(name, lx, yName);
        if (active) { ctx.font = font(600, 12); this.countTag(ctx, lx - ctx.measureText(name).width - 8, yName, active, 'right', background); }
        const figures = snapshot ? providerStats(snapshot, id) : null;
        if (lines >= 2) {
          ctx.textAlign = 'right'; ctx.font = font(400, 12);
          const streaming = this.threads.some(r => r.provider === id && this.t >= r.tFirst && this.t < r.tLast);
          const y2 = lines === 3 ? n.y + 7 : n.y + 12;
          if (figures && figures.outputPerSecond > 0) { ctx.fillStyle = C.fg; ctx.fillText(`${formatNumber(Math.round(figures.outputPerSecond))} tok/s`, lx, y2); }
          else { ctx.fillStyle = C.mutedFg; ctx.fillText(this.text(active ? (streaming ? 'Streaming' : 'Waiting') : 'Idle'), lx, y2); }
        }
        if (lines === 3 && figures?.firstTokenMs != null) {
          ctx.textAlign = 'right'; ctx.font = font(400, 12); ctx.fillStyle = C.mutedFg;
          ctx.fillText(`${this.text('First token')} ${formatLatency(figures.firstTokenMs)}`, lx, n.y + 24);
        }
      }
      ctx.globalAlpha = 1;
    }
  }

  /** One row per request beside its API key: cache share, first token, tokens delivered, total time. */
  private drawRow(ctx: CanvasRenderingContext2D, r: Thread, lx: number, y: number) {
    const C = this.colors!, t = this.t, [stage] = this.stageOf(r, t);
    rrect(ctx, lx, y - 8, 7, 7, 2); ctx.fillStyle = (r.provider && PROVIDER_COLORS[r.provider]) || C.mutedFg; ctx.fill();
    ctx.font = font(400, 12);
    const right = (txt: string, x: number, color: string) => { ctx.textAlign = 'right'; ctx.fillStyle = color; ctx.fillText(txt, x, y); };
    if (r.kind === 'error' && t >= r.tFail) {
      ctx.textAlign = 'left'; ctx.fillStyle = C.danger;
      ctx.fillText(fit(ctx, `${r.statusCode ?? ''} ${this.text(r.reason ?? 'Rejected')}`.trim(), COL.time - COL.bar), lx + COL.bar, y);
      return;
    }
    if (r.kind === 'running') { ctx.textAlign = 'left'; ctx.fillStyle = C.mutedFg; ctx.fillText(this.text('Running'), lx + COL.bar, y); return; }
    const bx = lx + COL.bar;
    rrect(ctx, bx, y - 7, COL.barW, 5, 2); ctx.fillStyle = C.muted; ctx.fill();
    const reached = t >= r.tArrive;
    if (reached && r.prompt > 0) {
      const read = r.read / r.prompt, write = r.write / r.prompt;
      if (read > .01) { rrect(ctx, bx, y - 7, Math.max(2.5, COL.barW * read), 5, 2); ctx.fillStyle = TOKEN_COLORS.cacheRead; ctx.fill(); }
      if (write > .01) { ctx.fillStyle = TOKEN_COLORS.cacheCreation; ctx.fillRect(bx + COL.barW * read, y - 7, Math.max(1.5, COL.barW * write), 5); }
      right(`${(r.share * 100).toFixed(0)}%`, lx + COL.pct, C.fg);
    }
    if (t >= r.tFirst && r.ttftMs !== undefined) right(formatLatency(r.ttftMs), lx + COL.ttft, C.fg);
    if (stage === 'connect' || stage === 'route' || stage === 'dispatch') right(`↑ ${formatNumber(r.prompt)}`, lx + COL.out, C.mutedFg);
    else right(formatNumber(Math.round(r.delivered)), lx + COL.out, C.fg);
    if (t >= r.tDone && r.durationMs !== undefined) right(formatLatency(r.durationMs), lx + COL.time, C.fg);
  }

  private drawKeys(view: LiveView, K: Config, background: string) {
    const C = this.colors!, ctx = view.ctx, W = view.w;
    for (const [key, n] of view.nodes) {
      if (!key.startsWith('k:')) continue;
      const id = key.slice(2), list = this.threads.filter(r => r.key === id), R = K.keyR * n.s;
      const live = list.some(r => r.kind === 'running' || this.t < (r.kind === 'error' ? r.tFail : r.tDone));
      ctx.globalAlpha = n.a;
      this.nodeBox(ctx, n.x, n.y, R, background, live ? rgba(C.fg, .5) : C.borderStrong, K.nodeLw);
      if (R >= 10) { ctx.font = font(700, R * .78); ctx.fillStyle = live ? C.fg : C.mutedFg; ctx.textAlign = 'center'; ctx.fillText(initials(id), n.x, n.y + R * .27); }
      if (K.labels !== 'none') {
        const lx = n.x + R + 10, maxW = W - K.pad - lx;
        ctx.textAlign = 'left'; ctx.font = font(600, 12); ctx.fillStyle = C.fg;
        const name = fit(ctx, id || this.text('API key'), maxW - 36);
        ctx.fillText(name, lx, n.y + 4);
        const count = list.filter(r => r.kind === 'running' || this.t < (r.kind === 'error' ? r.tFail : r.tDone)).length;
        if (count) this.countTag(ctx, lx + ctx.measureText(name).width + 8, n.y + 4, count, 'left', background);
        if (K.labels === 'full') {
          const rows = view.keyRows[id] ?? 0, ordered = list.slice().reverse();
          const shown = ordered.length > rows && rows >= 2 ? rows - 1 : Math.min(rows, ordered.length);
          ordered.slice(0, shown).forEach((r, i) => this.drawRow(ctx, r, lx, n.y + 23 + i * ROW));
          if (ordered.length > shown && rows >= 2) { ctx.font = font(400, 12); ctx.fillStyle = C.mutedFg; ctx.textAlign = 'left'; ctx.fillText(this.text(`${ordered.length - shown} more`), lx + COL.bar, n.y + 23 + shown * ROW); }
        }
      }
      ctx.globalAlpha = 1;
    }
  }

  /** kineticRouter: a rounded square with the brand gradient as its border, like the console's main button. */
  private drawHub(view: LiveView, K: Config, background: string) {
    const C = this.colors!, ctx = view.ctx, { x, y, r } = view.hub;
    rrect(ctx, x - r, y - r, 2 * r, 2 * r, r * .42);
    ctx.fillStyle = background; ctx.fill();
    const fill = ctx.createLinearGradient(x - r, y - r, x + r, y + r);
    fill.addColorStop(0, rgba('#53e1d2', C.dark ? .16 : .14)); fill.addColorStop(.52, rgba('#38b6e8', C.dark ? .13 : .11)); fill.addColorStop(1, rgba('#3789ef', C.dark ? .2 : .16));
    ctx.fillStyle = fill; ctx.fill();
    const edge = ctx.createLinearGradient(x - r, y - r, x + r, y + r);
    ([['#53e1d2', 0], ['#38cce4', .28], ['#38b6e8', .52], ['#379dec', .74], ['#3789ef', 1]] as const).forEach(([color, offset]) => edge.addColorStop(offset, color));
    ctx.lineWidth = K.hubLw; ctx.strokeStyle = edge; ctx.stroke();
    const mark = brandMark(C.dark);
    if (mark?.complete && mark.naturalWidth) ctx.drawImage(mark, x - K.markS / 2, y - K.markS / 2, K.markS, K.markS);
    if (K.labels !== 'none') {
      ctx.textAlign = 'center'; ctx.font = font(600, 12); ctx.fillStyle = C.fg;
      ctx.fillText('kineticRouter', x, y + r + 20);
      if (K.labels === 'full') {
        const concurrent = this.stats?.concurrent ?? 0;
        ctx.font = font(400, 12); ctx.fillStyle = C.mutedFg;
        ctx.fillText(this.text(concurrent ? `${formatNumber(concurrent)} concurrent` : 'Idle'), x, y + r + 36);
      }
    }
  }

  /** Errors are stated in words where they happened, in the console's danger badge style; the thread turns red. */
  private drawFailures(view: LiveView, K: Config, background: string) {
    if (K.labels === 'none') return;
    const t = this.t, hub = view.hub, stack = new Map<string, number>();
    for (const r of this.threads) {
      if (r.kind !== 'error' || t < r.tFail || t >= r.tEnd + T.unzip * .5) continue;
      const pn = r.provider ? view.nodes.get(`p:${r.provider}`) : undefined;
      const fade = Math.min(1, (t - r.tFail) / .4, (r.tEnd + T.unzip * .5 - t) / .9);
      const target = r.atRouter || !pn ? 'hub' : r.provider!, index = (stack.get(target) ?? -1) + 1;
      stack.set(target, index);
      const label = `${r.statusCode ?? ''} ${this.text(r.reason ?? 'Rejected')}`.trim();
      if (target === 'hub') this.pill(view, label, hub.x, hub.y - hub.r - 20 - index * 26, 'center', fade, background);
      else if (pn) this.pill(view, label, pn.x + K.provR * pn.s + 10, pn.y - 20 - index * 26, 'left', fade, background);
    }
  }

  private pill(view: LiveView, text: string, x: number, y: number, align: 'left' | 'center', alpha: number, background: string) {
    const C = this.colors!, ctx = view.ctx;
    ctx.font = font(500, 12);
    const w = ctx.measureText(text).width + 14, h = 22;
    const px = clamp(align === 'center' ? x - w / 2 : x, 4, view.w - w - 4), py = clamp(y - h / 2, 4, view.h - h - 4);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    rrect(ctx, px, py, w, h, 4); ctx.fillStyle = background; ctx.fill();
    ctx.fillStyle = rgba(C.danger, C.dark ? .1 : .08); ctx.fill();
    ctx.strokeStyle = rgba(C.danger, .26); ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = C.danger; ctx.textAlign = 'left'; ctx.fillText(text, px + 7, py + 15);
    ctx.globalAlpha = 1;
  }
}

/* ---------- Geometry ---------- */

function cubic(out: number[], x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, N: number, first: boolean) {
  for (let i = first ? 0 : 1; i <= N; i++) {
    const t = i / N, u = 1 - t;
    out.push(u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
  }
}

/** A thread drifts: a slow wave across its length, pinned at both ends. */
function sway(pts: number[], start: number, N: number, amp: number, phase: number, waves: number, tt: number) {
  if (amp < .05) return;
  const base = pts.slice(start * 2, (start + N + 1) * 2);
  for (let i = 1; i < N; i++) {
    const u = i / N;
    let tx = base[2 * i + 2]! - base[2 * i - 2]!, ty = base[2 * i + 3]! - base[2 * i - 1]!;
    const l = Math.hypot(tx, ty) || 1; tx /= l; ty /= l;
    const d = amp * Math.sin(Math.PI * u) * Math.sin(TAU * u * waves + phase + tt);
    pts[2 * (start + i)]! -= ty * d; pts[2 * (start + i) + 1]! += tx * d;
  }
}

function at(P: Path, s: number): [number, number] {
  const d = clamp(s, 0, 1) * P.L, cum = P.cum, pts = P.pts;
  let lo = 0, hi = cum.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid]! < d) lo = mid + 1; else hi = mid; }
  if (lo === 0) return [pts[0]!, pts[1]!];
  const seg = cum[lo]! - cum[lo - 1]! || 1, f = (d - cum[lo - 1]!) / seg;
  return [lerp(pts[2 * lo - 2]!, pts[2 * lo]!, f), lerp(pts[2 * lo - 1]!, pts[2 * lo + 1]!, f)];
}

function strokeRange(ctx: CanvasRenderingContext2D, P: Path, s0: number, s1: number) {
  s0 = clamp(s0, 0, 1); s1 = clamp(s1, 0, 1);
  if (s1 - s0 < 1e-4) return;
  const a = s0 * P.L, b = s1 * P.L, cum = P.cum, pts = P.pts;
  const [x0, y0] = at(P, s0);
  ctx.beginPath(); ctx.moveTo(x0, y0);
  let lo = 0, hi = cum.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid]! <= a) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < cum.length && cum[i]! < b; i++) ctx.lineTo(pts[2 * i]!, pts[2 * i + 1]!);
  const [x1, y1] = at(P, s1); ctx.lineTo(x1, y1);
  ctx.stroke();
}

function distanceTo(P: Path, x: number, y: number, s0: number, s1: number) {
  const pts = P.pts, cum = P.cum, a = s0 * P.L, b = s1 * P.L;
  let best = Infinity;
  for (let i = 1; i < cum.length; i++) {
    if (cum[i]! < a || cum[i - 1]! > b) continue;
    const x1 = pts[2 * i - 2]!, y1 = pts[2 * i - 1]!, x2 = pts[2 * i]!, y2 = pts[2 * i + 1]!;
    const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy || 1;
    const u = clamp(((x - x1) * dx + (y - y1) * dy) / l2, 0, 1);
    best = Math.min(best, Math.hypot(x - (x1 + u * dx), y - (y1 + u * dy)));
  }
  return best;
}

/* The kineticRouter mark, from the same files the console's brand mark uses. */
const marks: { dark?: HTMLImageElement; light?: HTMLImageElement } = {};
function brandMark(dark: boolean): HTMLImageElement | undefined {
  if (typeof Image === 'undefined') return undefined;
  const which = dark ? 'dark' : 'light';
  if (!marks[which]) { const image = new Image(); image.src = `/brand/kineticrouter/mark-${which}.webp`; marks[which] = image; }
  return marks[which];
}
