'use client';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { emptyCatalog, type PublishedCatalog } from '@kineticrouter/portal-contract';
import { fetchCatalog, listModels, type ListedModel } from '@/data/live-models';
import { usePublicSession } from './use-public-session';

const Context = createContext<{ data: PublishedCatalog; models: ListedModel[]; warning: string; loading: boolean }>({ data: emptyCatalog, models: [], warning: '', loading: true });

export function LiveCatalog({ initial, children }: { initial: PublishedCatalog | null; children: ReactNode }) {
  const { consoleOrigin, loaded, session } = usePublicSession();
  const user = session?.authenticated ? session.user?.id : undefined;
  return <CatalogForUser key={user ?? ''} initial={initial} consoleOrigin={consoleOrigin} loaded={loaded} user={user}>{children}</CatalogForUser>;
}

function CatalogForUser({ initial, consoleOrigin, loaded, user, children }: {
  initial: PublishedCatalog | null; consoleOrigin: string; loaded: boolean; user?: string; children: ReactNode;
}) {
  const [result, setResult] = useState<PublishedCatalog | null>();
  const data = result ?? initial ?? emptyCatalog;
  const [expiredThrough, setExpiredThrough] = useState(0);
  const models = useMemo(() => listModels(data).map(item =>
    item.newUntil && Date.parse(item.newUntil) <= expiredThrough ? { ...item, newUntil: undefined } : item
  ), [data, expiredThrough]);
  // One local wake-up at the next expiry, with no price checks or network polling.
  useEffect(() => {
    const expiry = models.reduce((next, item) => item.newUntil ? Math.min(next, Date.parse(item.newUntil)) : next, Infinity);
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => setExpiredThrough(Math.max(expiry, Date.now())), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [models]);
  const version = useRef(initial?.visionVersion ?? '0');
  const pending = !loaded || (!!user || !initial) && result === undefined;
  // A recheck can confirm or remove a badge even when every route already has a result.
  const needsVision = !pending && models.some(item => item.offers.some(({ model }) => model.chat));
  useEffect(() => {
    if (!loaded || (!user && initial)) return;
    const controller = new AbortController();
    void fetchCatalog(consoleOrigin, !!user, AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])).then(next => {
      if (controller.signal.aborted) return;
      version.current = next.visionVersion ?? '0';
      setResult(next);
    }, () => {
      if (!controller.signal.aborted) setResult(null);
    });
    return () => controller.abort();
  }, [consoleOrigin, initial, loaded, user]);

  useEffect(() => {
    if (!needsVision || typeof EventSource === 'undefined') return;
    let request: AbortController | undefined;
    const events = new EventSource(new URL('/portal/v1/public/vision-events', consoleOrigin));
    events.onmessage = event => {
      if (event.data === version.current) return;
      request?.abort();
      const controller = new AbortController();
      request = controller;
      void fetchCatalog(consoleOrigin, !!user, AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])).then(next => {
        if (controller.signal.aborted) return;
        version.current = next.visionVersion ?? '0';
        setResult(next);
      }, () => {
        if (!controller.signal.aborted && user) setResult(null);
      });
    };
    return () => { request?.abort(); events.close(); };
  }, [consoleOrigin, user, needsVision]);
  const warning = result === null && initial ? 'Your group rates could not be loaded. Showing public prices only.' :
    result === null ? 'Prices are temporarily unavailable. Reload to try again.' : '';
  return <Context.Provider value={{ data, models, warning, loading: pending }}>{children}</Context.Provider>;
}

export const useCatalog = () => useContext(Context);
export function CatalogNotice() {
  const { data, warning } = useCatalog();
  return <div className="catalog-notice">
    {warning && <p role="status">{warning}</p>}
    <p><span>Prices in credits include group multipliers.</span>{data.publishedAt && <span>Updated <time dateTime={data.publishedAt}>{data.publishedAt.slice(0, 16).replace('T', ' ')} UTC</time></span>}</p>
  </div>;
}
