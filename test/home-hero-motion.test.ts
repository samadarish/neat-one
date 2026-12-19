// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeHeroArtwork } from '../apps/site/components/home-hero-artwork';
import * as river from '../apps/site/components/river-delta';
import * as software from '../apps/site/components/river-delta-canvas';

let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('matches the 60% 50% cover crop in both wide and tall banners', () => {
  const [x, y, w, h] = river.riverFrame(1440, 147);
  expect(x).toBeCloseTo(0);
  expect(w).toBeCloseTo(1);
  expect(y).toBeCloseTo((1 - h) / 2);
  expect((w * 2062) / (h * 763)).toBeCloseTo(1440 / 147);
  const [left, top, width, height] = river.riverFrame(320, 160);
  expect(top).toBeCloseTo(0);
  expect(height).toBeCloseTo(1);
  expect(left).toBeCloseTo((1 - width) * .6);
  expect((width * 2062) / (height * 763)).toBeCloseTo(2);
});

it('eases in from the painting and resumes the same frame at the selected speeds', async () => {
  const scene = { draw: vi.fn(), dispose: vi.fn(), setImage: vi.fn(), resize: vi.fn() };
  const create = vi.spyOn(river, 'createRiverScene').mockReturnValue(scene);
  const reduced = Object.assign(new EventTarget(), { matches: true });
  let intersect: (visible: boolean) => void;
  let tick: FrameRequestCallback;
  const cancel = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => reduced);
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = visible => callback([{ isIntersecting: visible }]);
    }
    observe() { intersect(true); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const host = document.createElement('div');
  root = createRoot(host);
  await act(async () => root!.render(createElement(HomeHeroArtwork, { src: 'hero.webp', avif: 'hero.avif', webp: 'hero.webp' })));
  const image = host.querySelector('img')!;
  const canvas = host.querySelector('canvas')!;
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 640 } });
  image.dispatchEvent(new Event('load'));
  await vi.dynamicImportSettled();
  expect(create).not.toHaveBeenCalled();
  expect(canvas.hasAttribute('data-ready')).toBe(false);

  const playback = host.querySelector('button')!;
  expect(playback.getAttribute('aria-label')).toBe('Play animation');
  await act(async () => playback.click());
  await vi.dynamicImportSettled();
  expect(playback.getAttribute('aria-label')).toBe('Pause animation');
  expect(create).toHaveBeenCalledWith(canvas, image);
  let now = 100;
  const advance = (ms: number) => {
    for (let i = 0; i < ms; i += 100) tick!(now += 100);
  };
  tick!(now);
  const start = scene.draw.mock.calls[0][3];
  expect(scene.draw).toHaveBeenLastCalledWith(0, 0, 0, start);
  expect(canvas.style.opacity).toBe('0');
  advance(300);
  const early = Number(canvas.style.opacity);
  expect(early).toBeGreaterThan(0);
  expect(early).toBeLessThan(.3);
  expect(scene.draw).toHaveBeenLastCalledWith(.00625, .00625, .0125, start + .075);
  advance(300);
  expect(Number(canvas.style.opacity)).toBeGreaterThan(early);
  expect(canvas.hasAttribute('data-ready')).toBe(false);
  advance(2700);
  expect(canvas.hasAttribute('data-ready')).toBe(true);
  expect(canvas.style.opacity).toBe('');
  expect(scene.draw).toHaveBeenLastCalledWith(.25, .25, .5, start + 3);
  await act(async () => playback.click());
  await act(async () => playback.click());
  tick!(now += 5000);
  expect(scene.draw).toHaveBeenLastCalledWith(.25, .25, .5, start + 3);
  expect(canvas.hasAttribute('data-ready')).toBe(true);
  advance(300);
  expect(scene.draw).toHaveBeenLastCalledWith(.25625, .25625, .5125, start + 3.075);
  advance(3000);
  expect(scene.draw).toHaveBeenLastCalledWith(.5, .5, 0, start + 6);
  intersect!(false);
  expect(cancel).toHaveBeenLastCalledWith(1);
  intersect!(true);
  tick!(now += 5000);
  expect(scene.draw).toHaveBeenLastCalledWith(.5, .5, 0, start + 6);
  advance(6300);
  expect(scene.draw).toHaveBeenLastCalledWith(0, 1, 0, start + 12);
  image.dispatchEvent(new Event('load'));
  expect(scene.setImage).toHaveBeenCalledWith(image);
  await act(async () => playback.click());
  expect(cancel).toHaveBeenLastCalledWith(1);
  expect(playback.getAttribute('aria-label')).toBe('Play animation');
  reduced.matches = false;
  await act(async () => { reduced.dispatchEvent(new Event('change')); });
  expect(playback.getAttribute('aria-label')).toBe('Pause animation');
  await act(async () => root!.unmount());
  root = undefined;
  expect(scene.dispose).toHaveBeenCalledOnce();
});

it.each(['unsupported', 'compile error'])('keeps animating without WebGL (%s)', async failure => {
  const gpu = vi.spyOn(river, 'createRiverScene').mockImplementation(() => {
    if (failure === 'compile error') throw new Error('Shader unavailable');
    return undefined;
  });
  const scene = { draw: vi.fn(), dispose: vi.fn(), setImage: vi.fn(), resize: vi.fn() };
  const fallback = vi.spyOn(software, 'createCanvasScene').mockReturnValue(scene);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  let tick: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const host = document.createElement('div');
  root = createRoot(host);
  await act(async () => root!.render(createElement(HomeHeroArtwork, { src: 'hero.webp', avif: 'hero.avif', webp: 'hero.webp' })));
  const image = host.querySelector('img')!;
  const originalCanvas = host.querySelector('canvas');
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 1280 } });
  await act(async () => {
    image.dispatchEvent(new Event('load'));
    await vi.dynamicImportSettled();
  });
  await vi.dynamicImportSettled();
  const canvas = host.querySelector('canvas')!;
  expect(gpu).toHaveBeenCalledOnce();
  expect(canvas).not.toBe(originalCanvas);
  expect(fallback).toHaveBeenCalledWith(canvas, image);
  tick!(100);
  tick!(1600); // Even a slow first draw must not skip the fade.
  const start = scene.draw.mock.calls[0][3];
  expect(Number(canvas.style.opacity)).toBeGreaterThan(0);
  expect(Number(canvas.style.opacity)).toBeLessThan(.05);
  const partial = canvas.style.opacity;
  const button = host.querySelector('button')!;
  await act(async () => button.click());
  await act(async () => button.click());
  tick!(5000);
  expect(canvas.style.opacity).toBe(partial);
  expect(scene.draw.mock.calls[2]).toEqual(scene.draw.mock.calls[1]);
  for (let ms = 5100; ms <= 6800; ms += 100) tick!(ms);
  expect(scene.draw.mock.calls.at(-1)![3]).toBeCloseTo(start + 1.5 + 1 / 120);
  expect(canvas.hasAttribute('data-ready')).toBe(true);
});
