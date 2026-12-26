'use client';

import { useCallback, useState } from 'react';
import { messages } from '@kineticrouter/i18n';
import { useTranslations } from '@kineticrouter/i18n/react';
import { NotificationPill } from './Notifications.js';

type Incoming = { id: string; ticketId: string; sequence: number; body: string };
type ChatNotice = Omit<Incoming, 'body'> & { preview: string; count: number; welcome: boolean };

/** The stream already deduplicates deliveries. Keep only the latest preview per chat.
 * This count is local to the open pill and never changes the ticket's read state. */
export function useSupportNotices() {
  const [notices, setNotices] = useState<ChatNotice[]>([]);
  const receive = useCallback(({ id, ticketId, sequence, body }: Incoming, welcome = false) => {
    setNotices(current => {
      const previous = current.find(item => item.ticketId === ticketId);
      if (previous && (previous.id === id || previous.sequence >= sequence)) return current;
      const next = { id, ticketId, sequence, welcome, count: (previous?.count ?? 0) + 1, preview: body.trim().slice(0, 100) };
      return [next, ...current.filter(item => item.ticketId !== ticketId)];
    });
  }, []);
  const dismiss = useCallback((ticketId: string) => {
    setNotices(current => current.filter(item => item.ticketId !== ticketId));
  }, []);
  const clear = useCallback(() => setNotices([]), []);
  return { notices, receive, dismiss, clear };
}

type SupportPillsProps = Pick<ReturnType<typeof useSupportNotices>, 'notices' | 'dismiss'> & { enableSound?: () => void } &
  ({ href(ticketId: string): string; open?: never } | { open(ticketId: string): void; href?: never });

export function SupportPills({ notices, dismiss, href, open, enableSound }: SupportPillsProps) {
  const { text, interpolate } = useTranslations();
  return notices.map(({ ticketId, id, welcome, count, preview }, index) => {
    const close = () => dismiss(ticketId);
    const content = <>
      <strong>{welcome ? text('Welcome to kineticRouter!') : count > 1 ? interpolate(messages.newMessages, { 0: count }) : text('New support message')}</strong>
      <span translate="no">{welcome ? text('Questions about the API? We’re here to help.') : preview || text('Image')}</span>
      <span className="kr-pill-action">{text('Open chat')}</span>
    </>;
    return <NotificationPill key={id} tone="support" onDismiss={close} className={href ? 'public-notice public-support-notice' : ''}
      dismissLabel={welcome ? 'Dismiss welcome notification' : 'Dismiss message notification'}>
      {href
        ? <a className="kr-pill-content" href={href(ticketId)} onClick={close}>{content}</a>
        : <button type="button" className="kr-pill-content" onClick={() => { open(ticketId); close(); }}>{content}</button>}
      {enableSound && index === 0 && <button className="kr-pill-action" type="button" onClick={enableSound}
        title={text('Activate message sounds on this page.')}>{text('Enable sound')}</button>}
    </NotificationPill>;
  });
}
