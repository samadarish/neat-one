'use client';

import { useEffect, useState } from 'react';
import { startSupportNotifications, SupportSoundController } from '@kineticrouter/portal-contract/support-client';
import { SupportPills, useSupportNotices } from '@kineticrouter/brand-ui';
import { consolePageUrl } from '../data/public-console-origin.mjs';
import { usePublicSession } from './use-public-session';

export function SupportNotifications() {
  const { session, consoleOrigin, signedOut } = usePublicSession();
  const userId = session?.user?.id, csrfToken = session?.supportNotifications?.csrfToken;
  if (!userId || !csrfToken) return null;
  return <AccountNotifications key={userId} csrfToken={csrfToken} userId={userId} consoleOrigin={consoleOrigin} signedOut={signedOut} />;
}

// A new account gets a new listener and a fresh in-memory stack, with no exit animation for the old account.
function AccountNotifications({ userId, csrfToken, consoleOrigin, signedOut }: {
  userId: string; csrfToken: string; consoleOrigin: string; signedOut(): void;
}) {
  const { notices, receive, clear, dismiss } = useSupportNotices();
  const [restart, setRestart] = useState(0);
  useEffect(() => {
    const retry = () => setRestart(value => value + 1);
    window.addEventListener('portal:sign-out-failed', retry);
    return () => window.removeEventListener('portal:sign-out-failed', retry);
  }, []);
  useEffect(() => {
    let storage: Storage | undefined;
    try { storage = window.localStorage; } catch { /* Restricted browser storage. */ }
    const audio = new SupportSoundController({
      userId, origin: consoleOrigin, csrfToken: () => csrfToken, storage, unauthorized: signedOut,
      onState: () => {}, onPreferences: () => {},
    });
    audio.start(); void audio.connect();
    // Replacing a listener after a credential refresh keeps this account's pills.
    // A sign-out or permission failure still clears them immediately.
    let replacing = false;
    const listener = startSupportNotifications({
      origin: consoleOrigin, csrfToken,
      receive: (message, isWelcome) => { receive(message, isWelcome); void audio.notify(message.id); },
      preferences: value => { void audio.connect(value); },
      clear: () => { if (!replacing) clear(); audio.close(); }, unauthorized: signedOut,
    });
    return () => { replacing = true; listener.stop(); };
  }, [userId, csrfToken, consoleOrigin, signedOut, restart, receive, clear]);

  return <SupportPills notices={notices} dismiss={dismiss}
    href={ticketId => consolePageUrl(consoleOrigin, `/support?ticket=${encodeURIComponent(ticketId)}`)} />;
}
