'use client';

import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';

// Layout effects only run in the browser; on the server the plain effect is a no-op.
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** True when the reader has asked their system for less movement. */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion:reduce)').matches;
}

/** Whether a closing animation can be awaited: needs the Web Animations API (absent in test DOMs). Under reduced motion closing is a fade, which is still awaited. */
function canAnimateExit(): boolean {
  return typeof Element !== 'undefined' && typeof Element.prototype.getAnimations === 'function';
}

/**
 * Keeps an element in the page while it plays its closing animation.
 *
 * Render the element while `present` is true and put `data-closing` on it while
 * `closing` is true; its stylesheet decides what closing looks like. The element
 * is removed once the animations it is running have finished. Where nothing can
 * be awaited (no Web Animations API, or no animation running) it is removed at once,
 * exactly as if it were rendered with `open &&`.
 */
export function usePresence(open: boolean, ref: RefObject<Element | null>): { present: boolean; closing: boolean } {
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);
  else if (!open && present && !canAnimateExit()) setPresent(false);

  useEffect(() => {
    if (open || !present) return;
    const element = ref.current;
    if (!element) { setPresent(false); return; }
    let cancelled = false;
    const done = () => { if (!cancelled) setPresent(false); };
    // Reading the animations brings styles up to date, so the closing animation is already among them.
    const running = element.getAnimations({ subtree: true }).filter(animation => Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)));
    if (!running.length) done();
    else void Promise.allSettled(running.map(animation => animation.finished)).then(done);
    // Never leave a closed element behind, whatever happens to its animations.
    const fallback = window.setTimeout(done, 700);
    return () => { cancelled = true; window.clearTimeout(fallback); };
  }, [open, present, ref]);

  return { present: open || present, closing: !open && present };
}

/**
 * Animations, on `element` or around it, that scale or turn it while they run
 * (a menu opening from .98, say). Boxes measured meanwhile are distorted.
 */
function distortingAnimations(element: Element): Animation[] {
  if (typeof document.getAnimations !== 'function' || typeof KeyframeEffect === 'undefined') return [];
  return document.getAnimations().filter(animation => {
    const effect = animation.effect;
    if (!(effect instanceof KeyframeEffect) || effect.pseudoElement || !effect.target?.contains(element)) return false;
    if (animation.playState === 'finished' || animation.playState === 'idle') return false;
    if (!Number.isFinite(Number(effect.getComputedTiming().endTime))) return false;
    return effect.getKeyframes().some(frame => 'scale' in frame || 'rotate' in frame || 'transform' in frame);
  });
}

/**
 * Lets one indicator glide between the items of a group (a tab bar, a navigation list).
 *
 * The active item is the first match of `selector` inside `container`. Its box,
 * relative to the container, is written to the container as the CSS variables
 * --indicator-x, --indicator-y, --indicator-width and --indicator-height, and
 * `data-indicator` is set to "none" when nothing is active. The first placement
 * is instant; `data-indicator-ready` is added after it so a stylesheet can
 * transition only the moves that follow. The position follows resizes and
 * changes to the items' class, aria-selected, aria-current and data-active.
 */
export function useSlidingIndicator(container: RefObject<HTMLElement | null>, selector: string): void {
  useBrowserLayoutEffect(() => {
    const element = container.current;
    return element ? trackIndicator(element, selector) : undefined;
  }, [container, selector]);
}

/** useSlidingIndicator for an element React does not render. Returns a function that stops it. */
export function trackIndicator(element: HTMLElement, selector: string): () => void {
  let frame = 0;
  let scheduled = false;
  let waiting = false;
  let stopped = false;
  let observed: Element | null = null;
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => place()) : undefined;
  function place() {
    if (stopped) return;
    const active = element.querySelector<HTMLElement>(selector);
    if (active !== observed) {
      if (observed) resize?.unobserve(observed);
      if (active) resize?.observe(active);
      observed = active;
    }
    if (!active || !active.offsetParent) { element.dataset.indicator = 'none'; return; }
    // While the group is still scaling into place, measure once it has arrived.
    const distorting = distortingAnimations(element);
    if (distorting.length) {
      if (!waiting) { waiting = true; void Promise.allSettled(distorting.map(animation => animation.finished)).then(() => { waiting = false; place(); }); }
      return;
    }
    const outer = element.getBoundingClientRect();
    const inner = active.getBoundingClientRect();
    // The item's edges are rounded to whole device pixels of the page, as the browser
    // draws them, and then measured from the container. Rounding relative to the
    // container instead puts the highlight half a pixel off when the container itself
    // sits between pixels.
    const ratio = window.devicePixelRatio || 1;
    const snap = (value: number) => Math.round(value * ratio) / ratio;
    const px = (value: number) => `${Math.round(value * 1000) / 1000}px`;
    const originX = snap(outer.left + element.clientLeft - element.scrollLeft);
    const originY = snap(outer.top + element.clientTop - element.scrollTop);
    element.style.setProperty('--indicator-x', px(snap(inner.left) - originX));
    element.style.setProperty('--indicator-y', px(snap(inner.top) - originY));
    element.style.setProperty('--indicator-width', px(snap(inner.right) - snap(inner.left)));
    element.style.setProperty('--indicator-height', px(snap(inner.bottom) - snap(inner.top)));
    element.dataset.indicator = 'shown';
    // Transitions start only once the first placement has been painted, so the
    // indicator appears where it belongs instead of gliding in from a corner.
    if (!scheduled && typeof requestAnimationFrame === 'function') {
      scheduled = true;
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { element.dataset.indicatorReady = ''; }); });
    }
  }
  // Content that rises into place can leave a measurement a fraction of a pixel off; measure again once it has settled.
  const settled = (event: AnimationEvent) => { if (!event.pseudoElement && event.target instanceof Node && event.target.contains(element)) place(); };
  place();
  resize?.observe(element);
  const mutations = typeof MutationObserver === 'function' ? new MutationObserver(() => place()) : undefined;
  mutations?.observe(element, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-selected', 'aria-current', 'data-active'] });
  document.addEventListener('animationend', settled, true);
  // Web fonts change the width of text items once they load.
  void document.fonts?.ready.then(() => place());
  return () => {
    stopped = true;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    resize?.disconnect();
    mutations?.disconnect();
    document.removeEventListener('animationend', settled, true);
    delete element.dataset.indicatorReady;
  };
}
