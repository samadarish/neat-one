'use client';

import { useEffect, useRef, useState } from 'react';
import type { SupportMessage } from '@kineticrouter/portal-contract';
import { startSupportNotifications, SupportSoundController, SUPPORT_REPLY_NOTICE_MS } from '@kineticrouter/portal-contract/support-client';
import { usePresence } from '@kineticrouter/brand-ui';
import { consolePageUrl } from '../data/public-console-origin.mjs';
import { usePublicSession } from './use-public-session';
import { CloseIcon } from './icons';

type Notice = { ownerId: string; message: SupportMessage };

export function SupportNotifications() {
  const { session, consoleOrigin, signedOut } = usePublicSession();
  const userId = session?.user?.id, csrfToken = session?.supportNotifications?.csrfToken;
  const [welcome, setWelcome] = useState<Notice>();
  const [reply, setReply] = useState<Notice>();
  const [restart, setRestart] = useState(0);
  useEffect(() => {
    const retry = () => setRestart(value => value + 1);
    window.addEventListener('portal:sign-out-failed', retry);
    return () => window.removeEventListener('portal:sign-out-failed', retry);
  }, []);
  useEffect(() => {
    if (!userId || !csrfToken) return;
    let storage: Storage | undefined;
    try { storage = window.localStorage; } catch { /* Restricted browser storage. */ }
    const audio = new SupportSoundController({
      userId, origin: consoleOrigin, csrfToken: () => csrfToken, storage, unauthorized: signedOut,
      onState: () => {}, onPreferences: () => {},
    });
    audio.start(); void audio.connect();
    const listener = startSupportNotifications({
      origin: consoleOrigin, csrfToken,
      receive: (message, isWelcome) => { (isWelcome ? setWelcome : setReply)({ ownerId: userId, message }); void audio.notify(message.id); },
      preferences: value => { void audio.connect(value); },
      clear: () => { setWelcome(undefined); setReply(undefined); audio.close(); }, unauthorized: signedOut,
    });
    return () => { listener.stop(); audio.close(); };
  }, [userId, csrfToken, consoleOrigin, signedOut, restart]);
  useEffect(() => {
    if (!reply) return;
    const timer = setTimeout(() => setReply(undefined), SUPPORT_REPLY_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [reply]);

  const visible = (notice?: Notice) => csrfToken && notice && notice.ownerId === userId ? notice : undefined;
  return <div className="public-support-notices" aria-live="polite" aria-relevant="additions">
    {[welcome, reply].map((notice, index) => <SupportNotice key={index} notice={visible(notice)} ownerId={userId} welcome={index === 0} consoleOrigin={consoleOrigin} dismiss={() => (index === 0 ? setWelcome : setReply)(undefined)} />)}
  </div>;
}

/**
 * One notice slot. A dismissed or expired notice stays long enough to fade
 * away instead of vanishing; one that belongs to another account (after
 * signing out or switching) is removed at once.
 */
function SupportNotice({ notice, ownerId, welcome, consoleOrigin, dismiss }: { notice?: Notice; ownerId?: string; welcome: boolean; consoleOrigin: string; dismiss(): void }) {
  const element = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(notice);
  if (notice && notice !== shown) setShown(notice);
  const { present, closing } = usePresence(!!notice, element);
  const current = notice ?? shown;
  if (!present || !current || current.ownerId !== ownerId) return null;
  return <div key={current.message.id} ref={element} className="public-support-notice" data-closing={closing || undefined} inert={closing || undefined}>
    <a href={consolePageUrl(consoleOrigin, `/support?ticket=${encodeURIComponent(current.message.ticketId)}`)} onClick={dismiss}>
      <strong>{welcome ? 'Welcome to kineticRouter!' : 'New support message'}</strong>
      <span>{welcome ? 'Questions about the API? We’re here to help.' : current.message.body.trim().slice(0, 100) || 'Image'}</span>
      <span className="public-support-action">Open chat</span>
    </a>
    <button type="button" aria-label={welcome ? 'Dismiss welcome notification' : 'Dismiss message notification'} onClick={dismiss}><CloseIcon className="h-4 w-4" /></button>
  </div>;
}
