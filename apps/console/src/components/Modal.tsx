import { useEffect, useId, useLayoutEffect, useRef, type PropsWithChildren, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import { usePresence } from '@kineticrouter/brand-ui';
import { lockPageScroll } from '../lib/scroll-lock';

export function Modal({ open, title, description, children, footer, onClose, wide = false, dismissDisabled = false, initialFocusRef, returnFocusRef }: PropsWithChildren<{
  open: boolean;
  title: string;
  description?: string;
  footer?: ReactNode;
  onClose(): void;
  wide?: boolean;
  dismissDisabled?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
}>) {
  const modalRef = useRef<HTMLElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const { present, closing } = usePresence(open, layerRef);
  // While the dialog fades out it keeps showing what it showed when it was open,
  // even if the page has already cleared the state behind it.
  const shown = useRef({ title, description, children, footer });
  if (open) shown.current = { title, description, children, footer };
  const closeRef = useRef(onClose);
  const dismissDisabledRef = useRef(dismissDisabled);
  const titleId = useId();
  closeRef.current = onClose;
  dismissDisabledRef.current = dismissDisabled;
  // The dialog is fixed to the window. A page still rising into place around it would carry
  // it along for a moment (and could tuck it under the top bar), so that entrance is finished at once.
  useLayoutEffect(() => {
    if (!open) return;
    for (let element = layerRef.current?.parentElement; element; element = element.parentElement) {
      for (const animation of element.getAnimations?.() ?? []) if (Number.isFinite(Number(animation.effect?.getComputedTiming().endTime))) animation.finish();
    }
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const previousFocus = returnFocusRef?.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const focusable = () => Array.from(modalRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])') ?? []);
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); if (!dismissDisabledRef.current) closeRef.current(); }
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (!items.length) { event.preventDefault(); modalRef.current?.focus({ preventScroll: true }); return; }
      const first = items[0]!;
      const last = items.at(-1)!;
      if (document.activeElement === modalRef.current || !modalRef.current?.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', close);
    const frame = requestAnimationFrame(() => (initialFocusRef?.current ?? focusable()[0])?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', close);
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [open, initialFocusRef, returnFocusRef]);
  // The page's scrollbar stays hidden until the dialog has gone, not only while it is open. Brought back
  // as the close starts, it narrowed the window under the fading dialog, which shrank and slid sideways.
  // The lock is shared and counted (lib/scroll-lock.ts), so a dialog opening as another fades out cannot leave the page locked.
  useEffect(() => (present ? lockPageScroll() : undefined), [present]);
  if (!present) return null;
  const view = shown.current;
  return <div ref={layerRef} className="modal-layer" role="presentation" data-closing={closing || undefined} inert={closing || undefined}>
    <button className="modal-backdrop" tabIndex={-1} aria-label="Close dialog" disabled={dismissDisabled} onClick={onClose} />
    <section ref={modalRef} className={`modal ${wide ? 'modal-wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={dismissDisabled || undefined} tabIndex={-1}>
      <header className="modal-header"><div><h2 id={titleId}>{view.title}</h2>{view.description && <p>{view.description}</p>}</div><button className="icon-button" aria-label="Close dialog" disabled={dismissDisabled} onClick={onClose}><X size={18} /></button></header>
      <div className="modal-content">{view.children}</div>
      {view.footer && <footer className="modal-footer">{view.footer}</footer>}
    </section>
  </div>;
}

export function ConfirmDialog({ open, title, description, confirmLabel, danger = false, busy = false, onCancel, onConfirm }: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onCancel(): void;
  onConfirm(): void;
}) {
  return <Modal open={open} title={title} description={description} onClose={onCancel} footer={<><button className="button button-secondary" onClick={onCancel}>Cancel</button><button className={`button ${danger ? 'button-danger' : 'button-primary'}`} disabled={busy} onClick={onConfirm}>{busy ? 'Working…' : confirmLabel}</button></>}><div className="confirm-note">This action takes effect immediately.</div></Modal>;
}
