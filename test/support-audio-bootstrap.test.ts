// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportAudio, SUPPORT_AUDIO_BOOTSTRAP_SCRIPT } from '@kineticrouter/portal-contract/support-client';

class FakeContext extends EventTarget {
  static instances: FakeContext[] = [];
  state: AudioContextState = 'suspended';
  resume = vi.fn(async () => { this.state = 'running'; });
  close = vi.fn(async () => { this.state = 'closed'; });
  decodeAudioData = vi.fn(async () => ({ duration: 1 }));
  createBufferSource = vi.fn();
  constructor() { super(); FakeContext.instances.push(this); }
}

let listen: ReturnType<typeof vi.spyOn>;
const sounds: SupportAudio[] = [];
const create = () => { const sound = new SupportAudio(vi.fn()); sounds.push(sound); return sound; };
const install = () => new Function(SUPPORT_AUDIO_BOOTSTRAP_SCRIPT)();
function gesture(name = 'click', isTrusted = true) {
  const listener = listen.mock.calls.find(([type]) => type === name)![1] as EventListener;
  listener({ isTrusted } as Event);
}
beforeEach(() => {
  FakeContext.instances = [];
  listen = vi.spyOn(window, 'addEventListener');
  vi.stubGlobal('AudioContext', FakeContext);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })));
});
afterEach(() => {
  sounds.splice(0).forEach(sound => sound.close());
  for (const [type, listener] of listen.mock.calls) window.removeEventListener(type, listener, { capture: true });
  const browser = window as Window & { __kineticSupportAudio?: { context?: AudioContext } };
  void browser.__kineticSupportAudio?.context?.close();
  delete browser.__kineticSupportAudio;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('document-wide support audio activation', () => {
  it('retains a click before hydration or session loading and reuses its audio context for the signed-in listener', async () => {
    install();
    expect(FakeContext.instances).toHaveLength(0);
    gesture();
    const primed = FakeContext.instances[0]!;
    expect(primed.state).toBe('running');
    expect(fetch).not.toHaveBeenCalled();

    const sound = create();
    await sound.prepare();
    expect(FakeContext.instances).toEqual([primed]);
    expect(primed.resume).toHaveBeenCalledOnce();
    expect(primed.decodeAudioData).toHaveBeenCalledOnce();
    expect(primed.createBufferSource).not.toHaveBeenCalled();
  });

  it('silently resumes from ordinary clicks, keyboard interaction, and taps', () => {
    install();
    for (const name of ['click', 'keydown', 'pointerup']) {
      if (FakeContext.instances[0]) FakeContext.instances[0].state = 'suspended';
      gesture(name);
      expect(FakeContext.instances[0]!.state).toBe('running');
    }
    expect(FakeContext.instances).toHaveLength(1);
    expect(FakeContext.instances[0]!.resume).toHaveBeenCalledTimes(3);
    expect(FakeContext.instances[0]!.createBufferSource).not.toHaveBeenCalled();
  });

  it('installs once and does not treat synthetic events as browser activation', () => {
    install(); install();
    expect(listen.mock.calls).toHaveLength(3);
    gesture('click', false);
    expect(FakeContext.instances).toHaveLength(0);
  });

  it('releases the account context on logout and primes a fresh one for a subsequent session', async () => {
    install();
    const first = create(); await first.activate();
    const previous = FakeContext.instances[0]!;
    first.close();
    expect(previous.close).toHaveBeenCalledOnce();
    gesture('keydown');
    const next = create(); await next.prepare();
    expect(FakeContext.instances).toHaveLength(2);
    expect(previous.state).toBe('closed');
    expect(FakeContext.instances[1]!.state).toBe('running');
  });

  it('does not interrupt navigation when the browser has no audio API', () => {
    vi.stubGlobal('AudioContext', undefined);
    install();
    expect(() => gesture()).not.toThrow();
    expect(FakeContext.instances).toHaveLength(0);
  });
});
