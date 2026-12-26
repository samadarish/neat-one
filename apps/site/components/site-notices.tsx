'use client';

import { useCallback, useState, type ReactNode } from 'react';
import { NotificationPill, NotificationStack, type NotificationTone } from '@kineticrouter/brand-ui';
import { NoticeContext, type ShowNotice } from './site-notice-context';
import { SupportNotifications } from './support-notifications';
export { useSiteNotice } from './site-notice-context';

// Keep one transient confirmation alongside any persistent support notices.
export function SiteNoticeProvider({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<{ content: ReactNode; tone: NotificationTone; sequence: number }>();
  const show = useCallback<ShowNotice>((content, tone = 'success') => {
    setNotice(previous => ({ content, tone, sequence: (previous?.sequence ?? 0) + 1 }));
  }, []);
  return <NoticeContext.Provider value={show}>
    {children}
    <NotificationStack className="public-notices">
      <SupportNotifications />
      {notice && <NotificationPill key={notice.sequence} className="public-notice model-copy-notice"
        tone={notice.tone} duration={notice.tone === 'success' ? 2500 : undefined} onDismiss={() => setNotice(undefined)}>
        <div className="kr-pill-content">{notice.content}</div>
      </NotificationPill>}
    </NotificationStack>
  </NoticeContext.Provider>;
}
