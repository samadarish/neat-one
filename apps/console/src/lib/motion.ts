import { useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '@kineticrouter/brand-ui';

/** A formatted figure split into the number and the text around it: "$1,240.50" is "$", 1240.5, "". */
type Figure = { prefix: string; value: number; suffix: string; decimals: number; grouped: boolean };

const FIGURE = /^([^\d-]*)(-?[\d,]*\.?\d+)([^\d]*)$/;

export function parseFigure(text: string): Figure | undefined {
  const match = FIGURE.exec(text.trim());
  if (!match) return undefined;
  const [, prefix = '', digits = '', suffix = ''] = match;
  const value = Number(digits.replaceAll(',', ''));
  if (!Number.isFinite(value)) return undefined;
  return { prefix, value, suffix, decimals: digits.split('.')[1]?.length ?? 0, grouped: digits.includes(',') };
}

/** Writes a value in the same shape as `figure`: the same prefix, suffix, decimals and grouping. */
export function formatLike(figure: Figure, value: number): string {
  const fixed = value.toFixed(figure.decimals);
  const [whole = '0', fraction] = fixed.split('.');
  const groupedWhole = figure.grouped ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : whole;
  return `${figure.prefix}${groupedWhole}${fraction === undefined ? '' : `.${fraction}`}${figure.suffix}`;
}

const TWEEN_MS = 700;

/** Real browsers that animate; test DOMs (no Web Animations API) and reduced motion show figures as they are. */
function animates(): boolean {
  return typeof Element !== 'undefined' && typeof Element.prototype.getAnimations === 'function' && typeof requestAnimationFrame === 'function' && !prefersReducedMotion();
}
const easeOut = (t: number) => 1 - (1 - t) ** 4;

/**
 * Shows a formatted figure that glides to its new value when it changes, so a
 * refreshed number reads as a change rather than a flicker. With `countUp`, the
 * first value also counts up from zero (for figures that have just arrived).
 * Figures whose shape changes (for example "950K" to "1.2M") switch at once,
 * as does everything for readers who prefer reduced motion.
 */
export function useTweenedFigure(text: string, countUp = false): string {
  const start = useRef<string | undefined>(undefined);
  if (start.current === undefined) {
    const figure = countUp && animates() ? parseFigure(text) : undefined;
    start.current = figure ? formatLike(figure, 0) : text;
  }
  const [shown, setShown] = useState(start.current);
  // What is on screen right now, so a change in the middle of a glide continues from there.
  const onScreen = useRef(start.current);
  onScreen.current = shown;

  useEffect(() => {
    const from = parseFigure(onScreen.current);
    const to = parseFigure(text);
    if (!from || !to || from.prefix !== to.prefix || from.suffix !== to.suffix || from.value === to.value || !animates()) {
      setShown(text);
      return;
    }
    let frame = 0;
    let began = -1;
    const step = (now: number) => {
      if (began < 0) began = now;
      const progress = Math.min(1, Math.max(0, (now - began) / TWEEN_MS));
      if (progress >= 1) { setShown(text); return; }
      setShown(formatLike(to, from.value + (to.value - from.value) * easeOut(progress)));
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [text]);

  return shown;
}
