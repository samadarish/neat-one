'use client';

import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { prefersReducedMotion, trackIndicator, useSlidingIndicator } from '@kineticrouter/brand-ui';

// Layout effects only run in the browser; on the server the plain effect is a no-op.
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const indicatorSides = ['x', 'y', 'width', 'height'] as const;
type IndicatorBox = Record<(typeof indicatorSides)[number], string>;
// Where each named indicator last stood, so a page that replaces the whole
// header can let its indicator glide from the link the reader just left.
// Only a position left moments ago counts: after a detour through a page
// with a different header, the indicator simply appears.
const rememberedIndicators = new Map<string, { box: IndicatorBox; at: number }>();
const REMEMBER_MS = 1000;

function readIndicator(element: HTMLElement): IndicatorBox | undefined {
  if (element.dataset.indicator !== 'shown') return undefined;
  const box = {} as IndicatorBox;
  for (const side of indicatorSides) box[side] = element.style.getPropertyValue(`--indicator-${side}`);
  return box;
}

/**
 * useSlidingIndicator, plus memory across page changes. Navigation remounts
 * the page (and its header), so without `memory` the indicator would simply
 * appear under the new link. With it, the new indicator starts where the
 * previous one with the same name stood and glides into place.
 */
export function useGlidingIndicator(container: RefObject<HTMLElement | null>, selector: string, memory?: string): void {
  useSlidingIndicator(container, selector);
  useBrowserLayoutEffect(() => {
    const element = container.current;
    if (!element || !memory) return;
    const remembered = rememberedIndicators.get(memory);
    const previous = remembered && performance.now() - remembered.at < REMEMBER_MS ? remembered.box : undefined;
    const current = readIndicator(element);
    // Once it has arrived, a later reveal (display:none to shown) must not replay the glide.
    const arrived = (event: AnimationEvent) => {
      if (event.animationName !== 'site-indicator-arrive') return;
      element.removeAttribute('data-indicator-arrive');
      element.removeEventListener('animationend', arrived);
    };
    if (previous && current && indicatorSides.some(side => previous[side] !== current[side]) && !prefersReducedMotion()) {
      for (const side of indicatorSides) element.style.setProperty(`--indicator-from-${side}`, previous[side]);
      element.toggleAttribute('data-indicator-arrive', true);
      element.addEventListener('animationend', arrived);
    }
    return () => {
      element.removeEventListener('animationend', arrived);
      const last = readIndicator(element);
      if (last) rememberedIndicators.set(memory, { box: last, at: performance.now() });
      else rememberedIndicators.delete(memory);
    };
  }, [container, memory]);
}

/**
 * The same gliding indicator for markup React does not render (the imported
 * documentation HTML). Adds the indicator element to `container` and returns a
 * cleanup that removes it again.
 */
export function attachIndicator(container: HTMLElement, selector: string, indicatorClass: string): () => void {
  const indicator = document.createElement('span');
  indicator.classList.add('site-indicator', indicatorClass);
  indicator.setAttribute('aria-hidden', 'true');
  container.insertBefore(indicator, container.firstChild);
  container.classList.add('site-glide');
  const stop = trackIndicator(container, selector);
  return () => {
    stop();
    indicator.remove();
    container.classList.remove('site-glide');
    delete container.dataset.indicator;
  };
}

/**
 * One of several icons in the same place (menu and close, sun and moon, copy
 * and copied). The first icon is shown still; each later change eases the new
 * icon in. `ready` holds the movement back until the reader has acted, for
 * values that can also change on their own while the page starts.
 */
export function SwapIcon({ name, ready = true, children }: { name: string; ready?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(name);
  const [changed, setChanged] = useState(false);
  if (name !== shown) {
    setShown(name);
    if (ready) setChanged(true);
  }
  return <span key={name} className="site-swap" data-swap={changed ? 'in' : undefined}>{children}</span>;
}

// Becomes true one frame after the first page has rendered; every page that
// mounts after that arrived through in-site navigation.
let firstPageShown = false;

/** Marks the sections below the fold so they settle in as they scroll into view. */
function revealOnScroll(root: HTMLElement): (() => void) | undefined {
  if (typeof IntersectionObserver !== 'function') return undefined;
  const below = [...root.querySelectorAll<HTMLElement>('[data-reveal]')].filter(element => element.getBoundingClientRect().top >= window.innerHeight);
  if (!below.length) return undefined;
  // Content is hidden only under this class, which only this script adds:
  // without JavaScript, and for crawlers, every section stays visible.
  document.documentElement.classList.add('site-motion');
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const element = entry.target as HTMLElement;
      element.dataset.reveal = 'in';
      observer.unobserve(element);
    }
  }, { rootMargin: ['0px', '0px', '-6%', '0px'].join(' ') });
  for (const element of below) { element.dataset.reveal = 'pending'; observer.observe(element); }
  return () => {
    observer.disconnect();
    for (const element of below) if (element.dataset.reveal === 'pending') element.dataset.reveal = '';
  };
}

/**
 * The page's <main>. After an in-site navigation its content fades and rises
 * into place (never on the first load, so nothing delays the first paint),
 * and sections marked `data-reveal` settle in as they are scrolled to. With
 * reduced motion both are plain fades (the stylesheet drops the rise).
 */
export function RouteMain({ entrance = true, ...props }: ComponentProps<'main'> & { entrance?: boolean }) {
  const ref = useRef<HTMLElement>(null);
  useBrowserLayoutEffect(() => {
    const main = ref.current;
    if (!main) return;
    if (!firstPageShown) requestAnimationFrame(() => { firstPageShown = true; });
    else if (entrance) main.toggleAttribute('data-route-enter', true);
    return revealOnScroll(main);
  }, [entrance]);
  return <main ref={ref} {...props} />;
}
