import type { OwnAccount, RouteTestResult, Upstream, UpstreamInput } from '@kineticrouter/portal-contract/upstreams';

/** "cf.xxx.com" is read as https://cf.xxx.com; anything else is left for the form's check. */
export function normalizeAddress(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === 'https:' || trimmed === 'https://') return '';
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function originOrNull(value: string): string | null {
  try { return new URL(normalizeAddress(value)).origin; } catch { return null; }
}

export const hostLabel = (url: string) => url.replace(/^https?:\/\//, '');

/** A saved provider as the form's input, with some fields changed: for one-click changes outside the form. */
export function inputFromUpstream(upstream: Upstream, patch: Partial<UpstreamInput> = {}): UpstreamInput {
  return {
    name: upstream.name, platform: upstream.platform, baseUrl: upstream.baseUrl,
    website: upstream.websiteAuto ? '' : upstream.website ?? '',
    routes: upstream.routes.filter(route => !route.panel).map(route => ({ url: route.url, label: route.label })),
    preferredRoute: upstream.route.pinned ? upstream.route.preferred : null,
    // No secret: the server keeps the stored one (or the browser sign-in) while the method and panel address stay the same.
    auth: upstream.auth.method === 'password' ? { method: 'password', login: upstream.auth.login }
      : upstream.auth.method === 'access_token' ? { method: 'access_token', ...(upstream.auth.userId ? { userId: upstream.auth.userId } : {}) }
      // A sign-in kept in Chrome stays there: leaving keptIn out would ask for Connect again.
      : { method: 'browser_session', ...(upstream.auth.keptIn === 'chrome' ? { keptIn: 'chrome' as const } : {}) },
    funding: upstream.funding, notes: upstream.notes,
    ...patch,
  };
}

export const routeStatusText: Record<RouteTestResult['status'], string> = { ok: 'Good', slow: 'Slow', unstable: 'Drops requests', down: 'Down' };
export const routeStatusTone: Record<RouteTestResult['status'], 'success' | 'warning' | 'danger'> = { ok: 'success', slow: 'warning', unstable: 'warning', down: 'danger' };

/** Matched to its provider by domain only: changes to it wait until its address is one of the provider’s listed ones (or you choose its group, or it was made here). */
export const domainOnly = (account: OwnAccount) => account.match.via === 'domain' && Boolean(account.baseUrl) && account.match.groupSource !== 'manual' && account.match.groupSource !== 'created' && !account.madeHere;
