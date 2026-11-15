import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, Pause, PictureInPicture2, Play, Waypoints, X } from 'lucide-react';
import { useTranslations } from '@kineticrouter/i18n/react';
import type { LiveTraffic } from '@kineticrouter/portal-contract';
import { formatLatency, formatNumber } from '../lib/format';
import { PROVIDER_NAMES, ageOf, errorReason, liveStats, type LiveStats } from '../lib/live-traffic-model';
import type { LiveView, ThreadDetails, ViewKind } from '../lib/live-traffic-engine';
import { liveTrafficFeed as feed } from '../lib/live-traffic-feed';
import { canOpenDocumentPopout, canOpenVideoPopout, openDocumentPopout, openVideoPopout } from '../lib/live-traffic-popout';
import { UsageProviderIcon } from './UsageProviderIcon';
import './live-traffic.css';

const engine = feed.engine;
const useFeed = () => useSyncExternalStore(feed.subscribe, feed.getState, feed.getServerState);

/** Keeps the drawing colours in step with the console's light and dark themes. */
function useThemeColors() {
  useEffect(() => {
    engine.refreshColors();
    const observer = new MutationObserver(() => engine.refreshColors());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => observer.disconnect();
  }, []);
}

/** Draws the scene into a canvas for as long as it is mounted. */
function useEngineView(canvas: RefObject<HTMLCanvasElement | null>, kind: ViewKind) {
  const view = useRef<LiveView | null>(null);
  useEffect(() => {
    if (!canvas.current) return;
    const attached = engine.addView(canvas.current, kind);
    view.current = attached;
    return () => { engine.removeView(attached); view.current = null; };
  }, [canvas, kind]);
  return view;
}

/** The newest failure, while it is still news (a few seconds on the server's clock). */
function recentFailure(snapshot: LiveTraffic | null) {
  const latest = snapshot?.errors?.[0];
  return latest && snapshot && ageOf(latest.createdAt, snapshot) <= Math.max(8000, snapshot.pollMs + 2000) ? latest : null;
}

const percent = (value: number | null | undefined) => value == null ? '—' : `${value.toFixed(1)}%`;
const latency = (value: number | null | undefined) => value == null ? '—' : formatLatency(value);
const speed = (stats: LiveStats | null) => `${formatNumber(Math.round(stats?.outputPerSecond ?? 0))} tok/s`;

/** The eighth dashboard figure: every request in flight, drawn as a thread from API key to provider. */
export function LiveTrafficCard() {
  const { text } = useTranslations();
  const state = useFeed();
  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [open, setOpen] = useState(false);
  const labelId = useId();
  useEffect(() => feed.hold(), []);
  useEffect(() => { engine.setTranslator(text); }, [text]);
  // The floating panel belongs to this page; the other pop-outs live in their own windows.
  useEffect(() => () => { if (feed.getState().popout === 'float') feed.close(); }, []);
  useThemeColors();
  useEngineView(canvas, 'compact');
  const stats = useMemo(() => state.snapshot ? liveStats(state.snapshot) : null, [state.snapshot]);
  if (state.disabled) return null;
  const failure = recentFailure(state.snapshot);

  async function togglePopout() {
    if (feed.getState().popout) { feed.close(); return; }
    const title = text('Live traffic');
    const release = feed.hold();
    const closed = () => { feed.setPopout(null, null); release(); };
    if (canOpenDocumentPopout()) {
      try { feed.setPopout('document', await openDocumentPopout(engine, title, closed)); return; } catch { /* try the next kind */ }
    }
    if (canOpenVideoPopout() && video.current) {
      try { feed.setPopout('video', await openVideoPopout(engine, video.current, title, paused => feed.setPaused(paused), closed)); return; } catch { /* try the next kind */ }
    }
    feed.setPopout('float', closed);
  }

  const popoutLabel = state.popout ? 'Close pop-out' : 'Pop out live traffic';
  return <article className="card overview-kpi live-kpi" aria-labelledby={labelId}>
    <div className="overview-kpi-heading">
      <span className="overview-kpi-icon"><Waypoints size={18} aria-hidden="true" /></span>
      <span className="live-kpi-tools">
        <button type="button" className="icon-button live-tool" aria-pressed={!!state.popout} aria-label={popoutLabel} title={popoutLabel} onClick={() => void togglePopout()}><PictureInPicture2 size={18} aria-hidden="true" /></button>
        <button type="button" className="icon-button live-tool" aria-label="Expand live traffic" title="Expand" onClick={() => setOpen(true)}><Maximize2 size={18} aria-hidden="true" /></button>
      </span>
    </div>
    <span className="overview-kpi-label" id={labelId}>Live Traffic</span>
    <button type="button" className="live-kpi-scene" aria-label="Open live traffic" onClick={() => setOpen(true)}><canvas ref={canvas} aria-hidden="true" /></button>
    <small className="live-kpi-foot">
      {failure ? <span className="live-kpi-error">{failure.statusCode} {text(errorReason(failure))}</span> : <>
        <span>{stats?.concurrent ? `${formatNumber(stats.concurrent)} concurrent` : 'Idle'}</span>
        {stats?.firstTokenMs != null && <span className="live-kpi-mid">{`First token ${formatLatency(stats.firstTokenMs)}`}</span>}
        <span>{speed(stats)}</span>
      </>}
    </small>
    <video ref={video} className="live-video" muted playsInline aria-hidden="true" />
    {open && <LiveTrafficDialog onClose={() => setOpen(false)} onTogglePopout={() => void togglePopout()} />}
    {state.popout === 'float' && <LiveTrafficFloat />}
  </article>;
}

function Figure({ label, value, bad = false }: { label: string; value: string; bad?: boolean }) {
  return <div><dt>{label}</dt><dd className={bad ? 'live-bad' : undefined}>{value}</dd></div>;
}

/** The expanded view, built like the console's dialogs: the seven figures in the header, the threads below. */
function LiveTrafficDialog({ onClose, onTogglePopout }: { onClose(): void; onTogglePopout(): void }) {
  const state = useFeed();
  const section = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<HTMLDivElement>(null);
  const view = useEngineView(canvas, 'expanded');
  const [tip, setTip] = useState<{ details: ThreadDetails; x: number; y: number } | null>(null);
  const titleId = useId(), descriptionId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // The same focus, Escape and scroll behaviour as the console's Modal.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); return; }
      if (event.key !== 'Tab' || !section.current) return;
      const items = Array.from(section.current.querySelectorAll<HTMLElement>('button:not([disabled])'));
      const first = items[0], last = items.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      else if (!section.current.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', keydown);
    const frame = requestAnimationFrame(() => closeButton.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', keydown);
      document.body.style.overflow = overflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  // The tooltip follows the request under the pointer, refreshed a few times a second.
  useEffect(() => {
    const id = window.setInterval(() => {
      const current = view.current;
      const details = current?.pointer ? engine.details(current) : null;
      setTip(details && current?.pointer ? { details, x: current.pointer.x, y: current.pointer.y } : null);
    }, 200);
    return () => window.clearInterval(id);
  }, [view]);

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!view.current) return;
    const box = event.currentTarget.getBoundingClientRect();
    view.current.pointer = { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  function onPointerLeave() {
    if (view.current) { view.current.pointer = null; view.current.hover = null; }
    setTip(null);
  }

  const stats = useMemo(() => state.snapshot ? liveStats(state.snapshot) : null, [state.snapshot]);
  const [statusLabel, statusTone] = state.paused ? ['Paused', ''] : state.snapshot?.limited ? ['Updates delayed', 'degraded'] : stats?.concurrent ? ['Live', 'ready'] : ['Idle', ''];
  const pauseLabel = state.paused ? 'Resume' : 'Pause';
  const popoutLabel = state.popout ? 'Close pop-out' : 'Pop out';
  return createPortal(<div className="modal-layer live-layer" role="presentation">
    <button type="button" className="live-backdrop" tabIndex={-1} aria-label="Close dialog" onClick={onClose} />
    <section ref={section} className="modal live-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} tabIndex={-1}>
      <header className="live-dialog-header">
        <div className="live-dialog-title">
          <h2 id={titleId}>Live traffic</h2>
          <span className={`readiness-badge ${statusTone}`} title={state.snapshot?.limited ? 'The request limit for your account was reached. Figures resume shortly.' : undefined}><i />{statusLabel}</span>
          <p id={descriptionId} className="sr-only">Each line is one request, from your API key through kineticRouter to the provider.</p>
        </div>
        <dl className="live-figures">
          <Figure label="Concurrent requests" value={stats ? formatNumber(stats.concurrent) : '—'} />
          <Figure label="Requests per minute" value={stats ? formatNumber(stats.requestsPerMinute) : '—'} />
          <Figure label="Average first token" value={latency(stats?.firstTokenMs)} />
          <Figure label="Average latency" value={latency(stats?.latencyMs)} />
          <Figure label="Output speed" value={speed(stats)} />
          <Figure label="Cache hit rate" value={percent(stats?.cacheHitRate)} />
          <Figure label="Errors, last 5 min" value={stats?.errors == null ? '—' : formatNumber(stats.errors)} bad={!!stats?.errors} />
        </dl>
        <div className="live-dialog-actions">
          <button type="button" className="icon-button" aria-pressed={state.paused} aria-label={pauseLabel} title={pauseLabel} onClick={() => feed.setPaused(!state.paused)}>{state.paused ? <Play size={18} aria-hidden="true" /> : <Pause size={18} aria-hidden="true" />}</button>
          <button type="button" className="icon-button" aria-pressed={!!state.popout} aria-label={popoutLabel} title={popoutLabel} onClick={onTogglePopout}><PictureInPicture2 size={18} aria-hidden="true" /></button>
          <button ref={closeButton} type="button" className="icon-button" aria-label="Close dialog" title="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
        </div>
      </header>
      <div ref={scene} className="live-scene">
        <canvas ref={canvas} role="img" aria-label={stats ? `${formatNumber(stats.concurrent)} concurrent requests` : 'Live traffic'} onPointerMove={onPointerMove} onPointerLeave={onPointerLeave} />
        {tip && <LiveTip tip={tip} scene={scene} />}
      </div>
    </section>
  </div>, document.body);
}

/** Details of the request under the pointer, in the console's tooltip style. */
function LiveTip({ tip, scene }: { tip: { details: ThreadDetails; x: number; y: number }; scene: RefObject<HTMLDivElement | null> }) {
  const { details, x, y } = tip;
  const width = scene.current?.clientWidth ?? 0, height = scene.current?.clientHeight ?? 0;
  const left = x + 280 > width ? Math.max(8, x - 280) : x + 16;
  const top = Math.max(8, Math.min(y - 20, height - 240));
  const finished = details.model !== null;
  const tone = details.tone === 'neutral' ? 'neutral' : details.tone;
  return <div className="live-tip" style={{ left, top }}>
    <header>
      {details.model && <UsageProviderIcon model={details.model} size={16} />}
      <strong>{details.model ?? details.key}</strong>
      <span className={`badge badge-${tone}`}>{details.code !== undefined && <span>{details.code}</span>}<span>{details.status}</span></span>
    </header>
    <dl>
      <dt>API key</dt><dd>{details.key || '—'}</dd>
      {finished && <>
        <dt>Provider</dt><dd>{details.provider ? PROVIDER_NAMES[details.provider] : '—'}</dd>
        <dt>Input</dt><dd>{`${formatNumber(details.prompt)} tokens`}</dd>
        <dt>Cache read</dt><dd>{`${formatNumber(details.read)} (${(details.share * 100).toFixed(1)}%)`}</dd>
        <dt>Cache creation</dt><dd>{formatNumber(details.write)}</dd>
        <dt>Output</dt><dd>{`${formatNumber(details.delivered)} tokens`}</dd>
        <dt>First token</dt><dd>{latency(details.ttftMs)}</dd>
        <dt>Total time</dt><dd>{latency(details.durationMs)}</dd>
      </>}
    </dl>
  </div>;
}

/** The pop-out for browsers that cannot open one: a panel that floats over the console and can be dragged. */
function LiveTrafficFloat() {
  const state = useFeed();
  const canvas = useRef<HTMLCanvasElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  useEngineView(canvas, 'pip');
  const stats = useMemo(() => state.snapshot ? liveStats(state.snapshot) : null, [state.snapshot]);

  function down(event: ReactPointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('button') || !panel.current) return;
    const box = panel.current.getBoundingClientRect();
    drag.current = { dx: event.clientX - box.left, dy: event.clientY - box.top };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag.current || !panel.current) return;
    const { offsetWidth: w, offsetHeight: h } = panel.current;
    setPosition({ left: Math.min(Math.max(0, event.clientX - drag.current.dx), window.innerWidth - w), top: Math.min(Math.max(0, event.clientY - drag.current.dy), window.innerHeight - h) });
  }
  const up = () => { drag.current = null; };

  return createPortal(<div ref={panel} className="live-float" role="dialog" aria-label="Live traffic, floating window" style={position ? { ...position, right: 'auto', bottom: 'auto' } : undefined}>
    <div className="live-float-bar" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <span className="live-float-title">Live traffic</span>
      <span className={`readiness-badge ${stats?.concurrent && !state.paused ? 'ready' : ''}`}><i />{state.paused ? 'Paused' : stats?.concurrent ? 'Live' : 'Idle'}</span>
      <button type="button" className="icon-button" aria-label="Close floating window" title="Close" onClick={() => feed.close()}><X size={16} aria-hidden="true" /></button>
    </div>
    <canvas ref={canvas} role="img" aria-label="Live traffic" />
  </div>, document.body);
}
