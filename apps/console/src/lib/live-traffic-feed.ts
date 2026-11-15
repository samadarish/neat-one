import type { LiveTraffic } from '@kineticrouter/portal-contract';
import { PortalApiError, portalApi } from './api';
import { LiveTrafficEngine } from './live-traffic-engine';

export type PopoutMode = 'document' | 'video' | 'float';
export type FeedState = {
  snapshot: LiveTraffic | null;
  /** The server has the feature turned off; the card is not shown. */
  disabled: boolean;
  /** The last read failed; the figures shown are the last good ones. */
  stale: boolean;
  popout: PopoutMode | null;
  /** The animation is frozen; the feed keeps reading so figures stay current. */
  paused: boolean;
};

const initial: FeedState = { snapshot: null, disabled: false, stale: false, popout: null, paused: false };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * One engine and one poller for the whole console. The dashboard card and an open pop-out each
 * hold it; with no holder it stops and forgets everything. It asks only as often as the server
 * says (`pollMs`), never while the tab is hidden unless a pop-out is showing, and backs off on errors.
 */
class LiveTrafficFeed {
  readonly engine = new LiveTrafficEngine();
  private holders = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight = false;
  private state: FeedState = initial;
  private readonly listeners = new Set<() => void>();
  private closePopout: (() => void) | null = null;

  readonly getState = () => this.state;
  readonly getServerState = () => initial;
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  /** Keeps the feed running until the returned function is called. */
  hold(): () => void {
    this.holders += 1;
    if (this.holders === 1) this.start();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holders -= 1;
      if (!this.holders) this.stop();
    };
  }

  /** Records an open pop-out. While one is showing, the feed keeps reading even when the tab is hidden. */
  setPopout(mode: PopoutMode | null, close: (() => void) | null) {
    this.closePopout = close;
    this.set({ ...this.state, popout: mode });
    if (mode && this.holders && !this.timer && !this.inFlight) this.schedule(0);
  }

  close() { this.closePopout?.(); }

  setPaused(paused: boolean) {
    this.engine.setPaused(paused);
    this.set({ ...this.state, paused });
  }

  private set(state: FeedState) { this.state = state; for (const listener of this.listeners) listener(); }

  private start() {
    document.addEventListener('visibilitychange', this.onVisibility);
    this.schedule(0);
  }

  private stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.engine.reset();
    this.engine.setPaused(false);
    this.set({ ...initial });
  }

  private readonly onVisibility = () => { if (!document.hidden && this.holders && !this.timer && !this.inFlight) this.schedule(0); };

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.poll(); }, ms);
  }

  private async poll() {
    if (!this.holders || this.state.disabled || this.inFlight) return;
    // A hidden tab with no pop-out waits; it resumes when the tab is shown again.
    if (document.hidden && !this.state.popout) return;
    this.inFlight = true;
    try {
      const snapshot = await portalApi<LiveTraffic>('/live-traffic', {}, 15_000);
      if (!this.holders) return;
      this.engine.ingest(snapshot);
      this.set({ ...this.state, snapshot, stale: false });
      this.schedule(clamp(snapshot.pollMs, 2000, 15 * 60_000));
    } catch (error) {
      if (!this.holders) return;
      if (error instanceof PortalApiError && error.status === 403) { this.set({ ...this.state, disabled: true }); return; }
      if (error instanceof PortalApiError && error.status === 401) { this.set({ ...this.state, stale: true }); return; }
      this.set({ ...this.state, stale: true });
      this.schedule(error instanceof PortalApiError && error.status === 429 ? 60_000 : 20_000);
    } finally {
      this.inFlight = false;
    }
  }
}

export const liveTrafficFeed = new LiveTrafficFeed();
