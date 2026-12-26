// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportSoundController } from '../packages/portal-contract/src/support-sound-client';
import { SupportAudioBlockedError } from '../packages/portal-contract/src/support-audio';

const audio = vi.hoisted(() => ({ instances: [] as Array<{ prepare: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn>; activate: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> }));
vi.mock('../packages/portal-contract/src/support-audio', () => ({
  SupportAudioBlockedError: class extends Error {},
  SupportAudio: class {
    prepare = vi.fn(async () => {}); start = vi.fn(async () => {}); activate = vi.fn(async () => {}); close = vi.fn();
    constructor() { audio.instances.push(this); }
    whenIdle() { return Promise.resolve(); } cancel() {}
  },
}));
const controllers: SupportSoundController[] = [];
beforeEach(() => { audio.instances.length = 0; localStorage.clear(); vi.spyOn(document, 'hasFocus').mockReturnValue(true); });
afterEach(() => { controllers.splice(0).forEach(controller => controller.close()); vi.restoreAllMocks(); });
function fixture({ sound = true, initialized = true } = {}) {
  const preferences = { sound, initialized }, claims = new Set<string>();
  const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const path = String(input), body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path.endsWith('notification-preferences')) {
      if (init?.method === 'PATCH' && (!body.initialize || !preferences.initialized)) { preferences.sound = body.sound; preferences.initialized = true; }
      return Response.json({ ok: true, data: preferences });
    }
    const claimed = preferences.sound && !claims.has(body.messageId);
    if (claimed) claims.add(body.messageId);
    return Response.json({ ok: true, data: { claimed } });
  });
  const create = (storage?: Storage, initializeFromStorage = true) => {
    const controller = new SupportSoundController({ userId: 'customer', origin: 'https://console.example.test', csrfToken: () => 'csrf', storage, initializeFromStorage, fetchImpl: fetchImpl as typeof fetch, onState: vi.fn(), onPreferences: vi.fn() });
    controllers.push(controller); return controller;
  };
  return { create, fetchImpl, preferences, claims };
}
describe('shared support sound delivery', () => {
  it('activates sound on startup by default without a separate enable step or a sample sound', async () => {
    const f = fixture(), controller = f.create();
    controller.start(); controller.start();
    expect(audio.instances[0]!.activate).toHaveBeenCalledOnce();
    expect(audio.instances[0]!.start).not.toHaveBeenCalled();
    expect(f.fetchImpl).not.toHaveBeenCalled();
    await controller.notify('first-reply');
    expect(audio.instances[0]!.start).toHaveBeenCalledOnce();
  });
  it('plays a reaction with the reaction sound, claiming it once by the reaction ID', async () => {
    const f = fixture(), first = f.create(), second = f.create();
    await Promise.all([first.notify('reaction-1', 'reaction'), second.notify('reaction-1', 'reaction')]);
    const prepared = audio.instances.flatMap(instance => instance.prepare.mock.calls.map(call => call[0]));
    expect(prepared).toEqual(['reaction', 'reaction']);
    const started = audio.instances.flatMap(instance => instance.start.mock.calls.map(call => call[0]));
    expect(started).toEqual(['reaction']);
    expect([...f.claims]).toEqual(['reaction-1']);
    f.preferences.sound = false;
    await first.notify('reaction-2', 'reaction');
    expect(audio.instances.flatMap(instance => instance.start.mock.calls)).toHaveLength(1);
  });
  it('retries activation on ordinary clicks, typing, taps, and returning to the page and removes listeners on logout', () => {
    const f = fixture(), controller = f.create(), listen = vi.spyOn(window, 'addEventListener');
    controller.start();
    const activation = audio.instances[0]!.activate;
    for (const name of ['click', 'keydown', 'pointerup']) {
      const listener = listen.mock.calls.find(([type]) => type === name)![1] as EventListener;
      listener({ isTrusted: true } as Event);
    }
    window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('pageshow'));
    expect(activation).toHaveBeenCalledTimes(6);
    window.dispatchEvent(new Event('click'));
    expect(activation).toHaveBeenCalledTimes(6);
    controller.close();
    window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('pageshow'));
    expect(activation).toHaveBeenCalledTimes(6);
  });
  it('preserves an explicit local mute instead of automatically enabling it on startup or focus', async () => {
    const f = fixture({ sound: false });
    localStorage.setItem('kinetic-support-alerts:customer', JSON.stringify({ sound: false }));
    const controller = f.create(localStorage); controller.start();
    window.dispatchEvent(new Event('focus'));
    expect(audio.instances[0]!.activate).not.toHaveBeenCalled();
    await controller.notify('muted');
    expect(audio.instances[0]!.start).not.toHaveBeenCalled();
    await controller.setSound(true);
    expect(audio.instances[0]!.activate).toHaveBeenCalledOnce();
  });
  it('plays once when website and console tabs receive the same message', async () => {
    const f = fixture(), website = f.create(), consoleTab = f.create();
    await Promise.all([website.notify('message-1'), consoleTab.notify('message-1')]);
    expect(audio.instances.reduce((sum, instance) => sum + instance.start.mock.calls.length, 0)).toBe(1);
    expect(f.fetchImpl.mock.calls.every(([, init]) => init?.credentials === 'include')).toBe(true);
    expect(f.fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('notification-claims'))[0]?.[1]?.headers).toMatchObject({ 'X-CSRF-Token': 'csrf' });
  });
  it('gives the focused website priority and lets a background console cover blocked audio', async () => {
    const f = fixture(), consoleTab = f.create(), website = f.create();
    const focus = vi.mocked(document.hasFocus);
    // The background tab receives the event first in both cases.
    focus.mockReturnValueOnce(false);
    await Promise.all([consoleTab.notify('message-1'), website.notify('message-1')]);
    expect(audio.instances[0]!.start).not.toHaveBeenCalled();
    expect(audio.instances[1]!.start).toHaveBeenCalledOnce();
    focus.mockReturnValueOnce(false);
    audio.instances[1]!.prepare.mockRejectedValueOnce(new SupportAudioBlockedError());
    await Promise.all([consoleTab.notify('message-2'), website.notify('message-2')]);
    expect(audio.instances[0]!.start).toHaveBeenCalledOnce();
    expect(audio.instances[1]!.start).toHaveBeenCalledOnce();
  });
  it('starts every new message while the previous chime is still playing', async () => {
    const f = fixture(), controller = f.create(), { start } = audio.instances[0]!;
    let finish!: () => void;
    const playing = new Promise<void>(resolve => { finish = resolve; });
    start.mockReturnValueOnce(playing);
    const first = controller.notify('first');
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    try {
      const burst = Promise.all([controller.notify('second'), controller.notify('third')]);
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(3));
      await burst;
      expect(start.mock.calls).toEqual([['message'], ['message'], ['message']]);
      expect(f.fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname))
        .toEqual(Array(3).fill('/portal/v1/support/notification-claims'));
    } finally {
      finish(); await first;
    }
  });
  it('lets a later message through a slow claim and drops the pending sound on mute', async () => {
    const f = fixture(), controller = f.create(), { start } = audio.instances[0]!;
    let release!: (response: Response) => void;
    f.fetchImpl.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
    const first = controller.notify('slow');
    await vi.waitFor(() => expect(f.fetchImpl).toHaveBeenCalledOnce());
    const second = controller.notify('fast');
    try {
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      await second;
      await controller.setSound(false);
    } finally {
      release(Response.json({ ok: true, data: { claimed: true } }));
    }
    await first;
    expect(start).toHaveBeenCalledOnce();
  });
  it('does not let a blocked tab consume the ready tab’s claim or replay queued old sounds', async () => {
    const f = fixture(), blocked = f.create(), ready = f.create();
    audio.instances[0]!.prepare.mockRejectedValueOnce(new SupportAudioBlockedError());
    await Promise.all([blocked.notify('message-1'), blocked.notify('message-2'), ready.notify('message-1')]);
    expect(audio.instances[0]!.start).not.toHaveBeenCalled();
    expect(audio.instances[1]!.start).toHaveBeenCalledOnce();
    expect(f.claims.has('message-2')).toBe(false);
    await blocked.activate(); await blocked.notify('message-3');
    expect(audio.instances[0]!.start).toHaveBeenCalledOnce();
  });
  it('honors server mute and initializes an explicit local preference only once', async () => {
    const f = fixture({ initialized: false });
    localStorage.setItem('kinetic-support-alerts:customer', JSON.stringify({ sound: false, desktop: true }));
    const first = f.create(localStorage); await first.connect();
    expect(f.preferences).toEqual({ sound: false, initialized: true });
    await first.notify('message-1'); expect(f.claims.size).toBe(0);
    const second = f.create(); await second.connect();
    expect(f.preferences.sound).toBe(false);
    await first.setSound(true); await second.connect(); await second.notify('message-2');
    expect(audio.instances[1]!.start).toHaveBeenCalledOnce();
    localStorage.clear();
  });
  it('never lets a public-site default override the existing console mute during initialization', async () => {
    const f = fixture({ initialized: false });
    localStorage.clear();
    const publicPage = f.create(localStorage, false);
    await publicPage.connect(); await publicPage.connect({ sound: true, initialized: false });
    expect(f.preferences.initialized).toBe(false);
    localStorage.setItem('kinetic-support-alerts:customer', JSON.stringify({ sound: false }));
    const consolePage = f.create(localStorage); await consolePage.connect(); await publicPage.connect();
    expect(f.preferences).toEqual({ sound: false, initialized: true });
    await publicPage.notify('muted'); expect(f.claims.size).toBe(0);
    localStorage.clear();
  });
  it('cancels playback and requests after logout', async () => {
    const f = fixture(), controller = f.create();
    controller.close(); await controller.notify('message-1');
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(audio.instances[0]!.close).toHaveBeenCalled();
  });
});
