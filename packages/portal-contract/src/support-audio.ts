import { SUPPORT_REACTION_SOUND_GAIN, SUPPORT_REACTION_SOUND_URL, SUPPORT_SOUND_URL, type SupportSoundKind } from './support-alerts.js';

const SOUNDS: Record<SupportSoundKind, { url: string; gain: number }> = {
  message: { url: SUPPORT_SOUND_URL, gain: 1 },
  reaction: { url: SUPPORT_REACTION_SOUND_URL, gain: SUPPORT_REACTION_SOUND_GAIN },
};

export class SupportAudioBlockedError extends Error {
  constructor() { super('Interact with this page to activate message sounds.'); this.name = 'SupportAudioBlockedError'; }
}

type SoundState = { ready: boolean; blocked: boolean };
type Playback = { finished: Promise<void>; stop(): void };
type AudioBrowser = Window & { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext; __kineticSupportAudio?: { context?: AudioContext } };

/** Runs in the document head so interaction before hydration or session loading is retained. */
export const SUPPORT_AUDIO_BOOTSTRAP_SCRIPT = String.raw`(() => {
  const browser = window;
  if (browser.__kineticSupportAudio) return;
  const activation = {};
  browser.__kineticSupportAudio = activation;
  const activate = (event) => {
    if (!event.isTrusted) return;
    try {
      if (!activation.context || activation.context.state === 'closed') {
        const Constructor = browser.AudioContext ?? browser.webkitAudioContext;
        if (!Constructor) return;
        activation.context = new Constructor();
      }
      if (activation.context.state !== 'running') void activation.context.resume().catch(() => {});
    } catch { /* Retry on a later interaction; never interrupt navigation. */ }
  };
  for (const name of ['click', 'keydown', 'pointerup']) browser.addEventListener(name, activate, { capture: true, passive: true });
})();`;

/** One quietly activated audio context per signed-in tab; activation never plays a sample. */
export class SupportAudio {
  private context?: AudioContext;
  private readonly buffers = new Map<SupportSoundKind, AudioBuffer>();
  private readonly loading = new Map<SupportSoundKind, Promise<AudioBuffer>>();
  private readonly loadControllers = new Set<AbortController>();
  private current?: Playback;
  private blocked = false;
  private closed = false;

  constructor(private readonly onState: (state: SoundState) => void) {}

  private report() { this.onState({ ready: this.context?.state === 'running', blocked: this.blocked }); }
  private readonly stateChanged = () => {
    if (this.context?.state === 'running') this.blocked = false;
    else this.current?.stop();
    this.report();
  };
  private getContext() {
    if (this.closed) throw new Error('Message sounds are closed.');
    if (!this.context) {
      const Constructor = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Constructor) throw new Error('Message sounds are unavailable in this browser.');
      const primed = (window as AudioBrowser).__kineticSupportAudio;
      this.context = primed?.context && primed.context.state !== 'closed' ? primed.context : new Constructor();
      if (primed) primed.context = this.context;
      this.context.addEventListener('statechange', this.stateChanged);
      this.report();
    }
    return this.context;
  }

  private async resume(reportBlocked: boolean) {
    const context = this.getContext();
    if (context.state !== 'running') {
      // Start resume synchronously in the click/keydown call stack. Autoplay-denied
      // resume promises can remain pending indefinitely, so never wait on one in a lock.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          context.resume(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new SupportAudioBlockedError()), 600); }),
        ]);
      } catch {
        if (reportBlocked && !this.closed) { this.blocked = true; this.report(); }
        throw new SupportAudioBlockedError();
      } finally { clearTimeout(timer); }
    }
    if (this.closed || context.state !== 'running') throw new SupportAudioBlockedError();
    this.blocked = false; this.report();
  }

  private loadBuffer(kind: SupportSoundKind = 'message') {
    const loaded = this.buffers.get(kind);
    if (loaded) return Promise.resolve(loaded);
    let loading = this.loading.get(kind);
    if (!loading) {
      const context = this.getContext(), controller = new AbortController();
      this.loadControllers.add(controller);
      const timer = setTimeout(() => controller.abort(), 5000);
      loading = fetch(SOUNDS[kind].url, { signal: controller.signal })
        .then(response => { if (!response.ok) throw new Error('The message sound could not be loaded.'); return response.arrayBuffer(); })
        .then(bytes => context.decodeAudioData(bytes))
        .then(buffer => { if (this.closed) throw new Error('Message sounds are closed.'); this.buffers.set(kind, buffer); return buffer; })
        .catch(cause => { this.loading.delete(kind); throw cause; })
        .finally(() => { clearTimeout(timer); this.loadControllers.delete(controller); });
      this.loading.set(kind, loading);
    }
    return loading;
  }

  /** Call directly from a trusted gesture, before awaiting anything else. */
  async activate() {
    await this.resume(false);
    // Warm the small MP3 without attaching any source to the speakers.
    void this.loadBuffer().catch(() => {});
  }

  /** Preparation occurs outside the cross-tab lock so blocked tabs cannot hold it. */
  async prepare(kind: SupportSoundKind = 'message') { await this.resume(true); await this.loadBuffer(kind); }

  whenIdle() { return this.current?.finished ?? Promise.resolve(); }

  /** Restart immediately instead of layering chimes. The promise tracks this source's lifetime. */
  start(kind: SupportSoundKind = 'message'): Promise<void> {
    const buffer = this.buffers.get(kind);
    if (!buffer || this.context?.state !== 'running' || this.closed) {
      this.blocked = !this.closed; this.report(); throw new SupportAudioBlockedError();
    }
    this.current?.stop();
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    // A reaction plays through a gain stage so it stays quieter than a new message.
    const gain = SOUNDS[kind].gain === 1 ? undefined : this.context.createGain();
    if (gain) { gain.gain.value = SOUNDS[kind].gain; source.connect(gain); gain.connect(this.context.destination); }
    else source.connect(this.context.destination);
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined, ended = false;
    const cleanup = () => {
      if (ended) return;
      ended = true; clearTimeout(timer); source.onended = null; source.disconnect(); gain?.disconnect();
      if (this.current === playback) this.current = undefined;
      finish();
    };
    const playback: Playback = { finished, stop: () => { try { source.stop(); } catch { /* Already ended. */ } cleanup(); } };
    this.current = playback;
    source.onended = cleanup;
    // Release the source even if a suspended document misses its end event.
    timer = setTimeout(playback.stop, Math.min(10000, buffer.duration * 1000 + 1000));
    try { source.start(); } catch (cause) { playback.stop(); throw cause; }
    return finished;
  }

  cancel() { this.current?.stop(); this.blocked = false; this.report(); }
  close() {
    if (this.closed) return;
    this.closed = true; this.current?.stop(); for (const controller of this.loadControllers) controller.abort();
    this.context?.removeEventListener('statechange', this.stateChanged);
    const primed = (window as AudioBrowser).__kineticSupportAudio;
    if (primed && primed.context === this.context) primed.context = undefined;
    void this.context?.close().catch(() => {});
    this.context = undefined; this.buffers.clear(); this.loading.clear(); this.loadControllers.clear(); this.blocked = false;
    this.report();
  }
}
