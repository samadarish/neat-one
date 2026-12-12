// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Modal } from './Modal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  document.body.style.overflow = '';
});

describe('Modal', () => {
  it('keeps the page scrollbar hidden until its closing animation ends, so the dialog does not shift as it fades', async () => {
    // One closing animation, finished by hand.
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const animation = { finished, finish: () => undefined, effect: { getComputedTiming: () => ({ endTime: 150 }) } } as unknown as Animation;
    Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [animation] });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (open: boolean) => root.render(<Modal open={open} title="A dialog" onClose={() => undefined}><p>Body</p></Modal>);

    await act(async () => render(true));
    expect(document.body.style.overflow).toBe('hidden');

    // Closing: still shown while it fades, and the scrollbar stays hidden.
    await act(async () => render(false));
    expect(document.querySelector('.modal-layer[data-closing]')).not.toBeNull();
    expect(document.body.style.overflow).toBe('hidden');

    // Gone: the scrollbar is back as it was.
    await act(async () => { finish(); await finished; });
    expect(document.querySelector('.modal-layer')).toBeNull();
    expect(document.body.style.overflow).toBe('');
    await act(async () => root.unmount());
    delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  });

  it('lets the page scroll again once every dialog has gone, when one opens as another fades out', async () => {
    // Each dialog's closing animation, finished by hand.
    const closings = new Map<Element, () => void>();
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value(this: Element) {
        if (!this.matches('.modal-layer[data-closing]')) return [];
        const finished = new Promise<void>(resolve => { closings.set(this, resolve); });
        return [{ finished, finish: () => undefined, effect: { getComputedTiming: () => ({ endTime: 150 }) } } as unknown as Animation];
      },
    });
    const finishClosing = async (title: string) => {
      const layer = [...document.querySelectorAll('.modal-layer[data-closing]')].find(element => element.textContent?.includes(title));
      await act(async () => { closings.get(layer!)!(); await Promise.resolve(); });
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (shown: 'first' | 'second' | null) => root.render(<>
      <Modal open={shown === 'first'} title="First" onClose={() => undefined}><p>One</p></Modal>
      <Modal open={shown === 'second'} title="Second" onClose={() => undefined}><p>Two</p></Modal>
    </>);

    await act(async () => render('first'));
    expect(document.body.style.overflow).toBe('hidden');
    // Save in one dialog opens the next (as Add provider → Connect): the first still fades out.
    await act(async () => render('second'));
    await finishClosing('First');
    expect(document.body.style.overflow).toBe('hidden');
    await act(async () => render(null));
    await finishClosing('Second');
    expect(document.querySelector('.modal-layer')).toBeNull();
    expect(document.body.style.overflow).toBe('');
    await act(async () => root.unmount());
    delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  });
});
