'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePresence } from '@kineticrouter/brand-ui';
import { CloseIcon } from './icons';
import { SupportNotifications } from './support-notifications';

const NoticeContext = createContext<(content: ReactNode) => void>(() => {});
export const useSiteNotice = () => useContext(NoticeContext);

// Keep one transient confirmation alongside any persistent support notices.
export function SiteNoticeProvider({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<{ content: ReactNode; sequence: number }>();
  const show = useCallback((content: ReactNode) => {
    setNotice(previous => ({ content, sequence: (previous?.sequence ?? 0) + 1 }));
  }, []);
  return <NoticeContext.Provider value={show}>
    {children}
    <div className="public-notices" aria-live="polite" aria-relevant="additions">
      <SupportNotifications />
      {notice && <ActionNotice key={notice.sequence}>{notice.content}</ActionNotice>}
    </div>
  </NoticeContext.Provider>;
}

function ActionNotice({ children }: { children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  const { present, closing } = usePresence(open, element);
  useEffect(() => {
    const timer = setTimeout(() => setOpen(false), 2500);
    return () => clearTimeout(timer);
  }, []);
  if (!present) return null;
  return <div ref={element} className="public-notice" data-closing={closing || undefined} inert={closing || undefined}>
    <div className="public-notice-content">{children}</div>
    <button type="button" aria-label="Dismiss message notification" onClick={() => setOpen(false)}><CloseIcon className="h-4 w-4" /></button>
  </div>;
}
