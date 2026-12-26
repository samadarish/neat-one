import type { SupportNotificationPreferences } from './support.js';
import { SupportAudio, SupportAudioBlockedError } from './support-audio.js';
import { readSupportPreferences, supportPreferenceKey, type SupportSoundKind } from './support-alerts.js';

type Options = {
  userId: string; origin: string; csrfToken(): string;
  onState(state: { ready: boolean; blocked: boolean }): void;
  onPreferences(sound: boolean): void; onError?(error: Error): void; unauthorized?(): void;
  storage?: Pick<Storage, 'getItem' | 'setItem'>; fetchImpl?: typeof fetch;
  initializeFromStorage?: boolean;
};

/** Audio is prepared locally, then claimed in the shared authenticated browser session. */
export class SupportSoundController {
  private readonly audio: SupportAudio;
  private readonly controller = new AbortController();
  private writes = Promise.resolve();
  private epoch = 0;
  private stopped = false;
  private started = false;
  private pendingWrites = 0;
  private enabled: boolean;
  private readonly activateGesture = (event: Event) => {
    if (event.isTrusted) this.activateIfEnabled();
  };
  private readonly activateIfEnabled = () => {
    if (!this.stopped && this.enabled) void this.activate().catch(() => {});
  };

  constructor(private readonly options: Options) {
    this.enabled = readSupportPreferences(options.userId, options.storage).sound;
    this.audio = new SupportAudio(options.onState);
  }
  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    window.addEventListener('click', this.activateGesture, { capture: true });
    window.addEventListener('keydown', this.activateGesture, { capture: true });
    window.addEventListener('pointerup', this.activateGesture, { capture: true });
    window.addEventListener('focus', this.activateIfEnabled);
    window.addEventListener('pageshow', this.activateIfEnabled);
    this.activateIfEnabled();
  }
  private async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await (this.options.fetchImpl ?? fetch)(new URL(`/portal/v1/support/${path}`, this.options.origin), {
      method, credentials: 'include', cache: 'no-store',
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(5000)]),
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': this.options.csrfToken() }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401) this.options.unauthorized?.();
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error?.message || 'Support notification settings are unavailable.');
    return result.data as T;
  }
  private apply(sound: boolean) {
    if (this.stopped) return;
    if (!sound) this.cancel();
    const changed = this.enabled !== sound;
    this.enabled = sound;
    if (sound && changed && this.started) this.activateIfEnabled();
    try {
      const previous = readSupportPreferences(this.options.userId, this.options.storage);
      this.options.storage?.setItem(supportPreferenceKey(this.options.userId), JSON.stringify({ ...previous, sound }));
    } catch { /* Sound works without browser storage. */ }
    this.options.onPreferences(sound);
  }
  async connect(preferences?: SupportNotificationPreferences) {
    if (this.pendingWrites || this.stopped) return;
    try {
      await this.writes;
      if (this.stopped || this.pendingWrites) return;
      const value = preferences ?? await this.request<SupportNotificationPreferences>('notification-preferences');
      // Migrate an explicit per-account setting once; a later tab never overwrites it.
      let saved: string | null | undefined;
      try { saved = this.options.storage?.getItem(supportPreferenceKey(this.options.userId)); } catch { /* Default on. */ }
      if (!value.initialized && saved && this.options.initializeFromStorage) {
        const initialized = await this.request<SupportNotificationPreferences>('notification-preferences', 'PATCH', { sound: this.enabled, initialize: true });
        if (!this.pendingWrites) this.apply(initialized.sound);
      } else if (!this.pendingWrites) {
        // Public defaults must not win initialization over an existing console mute.
        this.apply(!value.initialized && saved ? readSupportPreferences(this.options.userId, this.options.storage).sound : value.sound);
      }
    } catch (error) { if (!this.stopped) this.options.onError?.(error as Error); }
  }
  setSound(sound: boolean) {
    this.apply(sound);
    this.pendingWrites++;
    this.writes = this.writes.catch(() => {}).then(async () => {
      try { await this.request('notification-preferences', 'PATCH', { sound }); }
      catch (error) { if (!this.stopped) this.options.onError?.(error as Error); }
      finally { this.pendingWrites--; }
    });
    return this.writes;
  }
  activate() { return this.audio.activate(); }
  async test(kind: SupportSoundKind = 'message') {
    const epoch = this.epoch;
    await this.audio.prepare(kind);
    if (!this.stopped && epoch === this.epoch) await this.audio.start(kind);
  }
  /** Plays once per browser session for this ID: a message ID, or a reaction's own ID with `kind: 'reaction'`. */
  async notify(messageId: string, kind: SupportSoundKind = 'message') {
    const epoch = this.epoch, at = Date.now();
    const eligible = () => !this.stopped && this.enabled && epoch === this.epoch && Date.now() - at < 15000;
    try {
      // Only preference changes need ordering. A slow claim or a playing chime
      // must never hold up the next message.
      if (this.pendingWrites) await this.writes;
      if (!eligible()) return;
      await this.audio.prepare(kind);
      if (!eligible()) return;
      // Give the page in use first chance to play. A ready background tab still
      // covers a browser that blocked playback on the foreground page.
      if (document.hidden || !document.hasFocus()) {
        await new Promise<void>(resolve => setTimeout(resolve, 120));
        if (!eligible()) return;
      }
      // The claim checks the server mute and deduplicates across tabs atomically.
      const { claimed } = await this.request<{ claimed: boolean }>('notification-claims', 'POST', { messageId });
      if (claimed && eligible()) void this.audio.start(kind);
    } catch (error) {
      if (!eligible()) return;
      if (error instanceof SupportAudioBlockedError) this.epoch++;
      else this.options.onError?.(error as Error);
    }
  }
  cancel() { this.epoch++; this.audio.cancel(); }
  close() {
    this.stopped = true; this.cancel(); this.controller.abort(); this.audio.close();
    window.removeEventListener('click', this.activateGesture, { capture: true });
    window.removeEventListener('keydown', this.activateGesture, { capture: true });
    window.removeEventListener('pointerup', this.activateGesture, { capture: true });
    window.removeEventListener('focus', this.activateIfEnabled);
    window.removeEventListener('pageshow', this.activateIfEnabled);
  }
}
