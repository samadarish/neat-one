import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { NotificationPill, NotificationStack, type NotificationTone } from '@kineticrouter/brand-ui';

const ActionTarget = createContext<HTMLDivElement | null>(null);

// Route-owned messages keep their action callbacks and lifetime, but render alongside
// support messages outside the scrolling page and any route transitions.
export function NotificationHost({ children, support }: { children: ReactNode; support: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  return <ActionTarget.Provider value={target}>
    {children}
    <NotificationStack className="console-notifications">
      <div ref={setTarget} className="notification-actions" />
      {support}
    </NotificationStack>
  </ActionTarget.Provider>;
}

export type ActionNotice = { message: string; tone?: NotificationTone; undoId?: string; sequence?: number };

export function useActionNotice() {
  const [notice, setNotice] = useState<ActionNotice>();
  const clear = useCallback(() => setNotice(undefined), []);
  const show = useCallback((message: string, tone: NotificationTone = 'success', undoId?: string) => {
    setNotice(previous => ({ message, tone, undoId, sequence: (previous?.sequence ?? 0) + 1 }));
  }, []);
  return { notice, show, clear };
}

export function ActionPill({ notice, onClose, children, className }: {
  notice?: ActionNotice; onClose(): void; children?: ReactNode; className?: string;
}) {
  const target = useContext(ActionTarget);
  if (!notice) return null;
  const pill = <NotificationPill key={notice.sequence} className={className} tone={notice.tone ?? 'success'}
    onDismiss={onClose} duration={notice.undoId ? 10_000 : undefined}>
    <div className="kr-pill-content">{notice.message}</div>
    {children}
  </NotificationPill>;
  return target ? createPortal(pill, target) : pill;
}
