'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from '@kineticrouter/i18n/react';
import { usePresence } from './motion.js';

export type NotificationTone = 'success' | 'info' | 'warning' | 'error' | 'support';

const durations: Record<NotificationTone, number | null> = {
  success: 4000, info: 4000, warning: 6000, error: null, support: 10_000,
};

const symbols: Record<NotificationTone, string> = {
  success: 'm5 12 4 4L19 6',
  info: 'M12 11v6m0-10h.01',
  warning: 'M12 7v6m0 4h.01M10.3 3.5 2 18a2 2 0 0 0 1.7 3h16.6a2 2 0 0 0 1.7-3L13.7 3.5a2 2 0 0 0-3.4 0Z',
  error: 'M12 6v7m0 4h.01',
  support: 'M21 14a4 4 0 0 1-4 4H9l-6 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z',
};

export function NotificationStack({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`kr-notifications ${className}`} aria-live="polite" aria-relevant="additions text">{children}</div>;
}

type PillProps = {
  tone: NotificationTone;
  children: ReactNode;
  onDismiss(): void;
  dismissLabel?: string;
  duration?: number | null;
  className?: string;
};

/** Mount a fresh pill (keyed by event, not text) for each new timer. */
export function NotificationPill({ tone, children, onDismiss, duration = durations[tone], dismissLabel = 'Dismiss message notification', className = '' }: PillProps) {
  const { text } = useTranslations();
  const element = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  const { present, closing } = usePresence(open, element);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const remaining = useRef(duration);
  const paused = hovered || focused;

  useEffect(() => {
    if (!open || paused || remaining.current === null) return;
    const start = Date.now();
    const timer = window.setTimeout(() => setOpen(false), remaining.current);
    return () => {
      window.clearTimeout(timer);
      if (remaining.current !== null) remaining.current = Math.max(0, remaining.current - (Date.now() - start));
    };
  }, [open, paused]);
  useEffect(() => { if (!present) onDismiss(); }, [present, onDismiss]);

  if (!present) return null;
  return <div ref={element} className={`kr-pill ${className}`} data-tone={tone}
    role={tone === 'error' ? 'alert' : 'status'} aria-atomic="true"
    data-closing={closing || undefined} inert={closing || undefined}
    onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={event => setFocused(event.currentTarget.contains(event.relatedTarget))}>
    <svg className="kr-pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={symbols[tone]} />
    </svg>
    {children}
    <button type="button" className="kr-pill-dismiss" aria-label={text(dismissLabel)} onClick={() => setOpen(false)}>
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M6 18 18 6" /></svg>
    </button>
  </div>;
}
