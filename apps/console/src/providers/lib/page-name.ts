import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { setPageTitle } from '../../lib/page-title';

/**
 * Names the browser tab after what it shows: "shep-api · Providers", "Change
 * log · Providers" (12 Dec 2026), so several providers opened in their own
 * tabs can be told apart. Set just after the console's own title, which names
 * every dashboard page "Providers" and is set by a parent (whose effects run
 * after this one's).
 */
export function useDashboardTitle(name: string | undefined) {
  const { pathname } = useLocation();
  useEffect(() => {
    if (!name) return;
    let current = true;
    queueMicrotask(() => { if (current) setPageTitle(`${name} · Providers`); });
    return () => { current = false; };
  }, [name, pathname]);
}
