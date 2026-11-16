import { useLayoutEffect, useRef, type RefObject } from 'react';

/** Plays an element's `[data-entering]` animation once, then removes the mark so a later re-display never replays it. */
function enter(node: HTMLElement) {
  node.dataset.entering = '';
  const done = (event: Event) => {
    if (event.target !== node) return;
    delete node.dataset.entering;
    node.removeEventListener('animationend', done);
    node.removeEventListener('animationcancel', done);
  };
  node.addEventListener('animationend', done);
  node.addEventListener('animationcancel', done);
}

/**
 * Lets items that arrive while a list or transcript is on screen settle in,
 * while everything that was already there appears at once.
 *
 * Items are the elements inside `container` that carry `attribute`, whose value
 * identifies them. Those present when the view first becomes `ready`, or when
 * `scope` changes (another chat or ticket), are only remembered. Later items get
 * `data-entering` for their stylesheet to animate. With `ordered`, the values
 * are positions: items placed before the newest known one (earlier history
 * loaded above) are remembered without animating. Re-renders, refetches and
 * reordering never replay an item, because each value animates at most once.
 */
export function useArrivals(container: RefObject<HTMLElement | null>, attribute: string, { scope = '', ready = true, ordered = false, version }: { scope?: string; ready?: boolean; ordered?: boolean; version: unknown }) {
  const known = useRef({ scope, values: new Set<string>(), newest: -Infinity, ready: false });
  useLayoutEffect(() => {
    const record = known.current;
    if (record.scope !== scope) Object.assign(record, { scope, values: new Set<string>(), newest: -Infinity, ready: false });
    const element = container.current;
    if (!element) return;
    for (const node of element.querySelectorAll<HTMLElement>(`[${attribute}]`)) {
      const value = node.getAttribute(attribute) ?? '';
      if (record.values.has(value)) continue;
      record.values.add(value);
      const position = Number(value);
      const later = !ordered || position > record.newest;
      if (ordered && Number.isFinite(position)) record.newest = Math.max(record.newest, position);
      if (record.ready && later) enter(node);
    }
    if (ready) record.ready = true;
  }, [container, attribute, scope, ready, ordered, version]);
}
