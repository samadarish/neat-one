import { cache } from 'react';
import { resolvePublicConsoleOrigin } from './public-console-origin.mjs';
import { fetchCatalog } from './live-models';

// React memoizes this public-only read within one render, including metadata.
export const publicCatalog = cache(async () => {
  const origin = resolvePublicConsoleOrigin(process.env.NEXT_PUBLIC_KINETICROUTER_CONSOLE_ORIGIN ?? process.env.KINETICROUTER_CONSOLE_ORIGIN, undefined, process.env.NODE_ENV === 'development');
  try { return await fetchCatalog(origin, false, AbortSignal.timeout(5000)); }
  catch { return null; }
});
