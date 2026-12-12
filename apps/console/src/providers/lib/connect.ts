import { useQuery } from '@tanstack/react-query';
import {
  PROVIDER_CONNECT_DASHBOARD_ORIGINS, PROVIDER_CONNECT_EXTENSION_ID,
  type ConnectStatus, type ConnectTicket, type ProviderConnectMessage, type ProviderConnectReply, type Upstream, type UpstreamAuthView,
} from '@kineticrouter/portal-contract/upstreams';
import { portalApi } from '../../lib/api';
import { relative } from './format';

/**
 * Connect: for Sub2API panels whose sign-in has a captcha. The owner signs in
 * by hand in Chrome or Brave, and the kineticRouter Connect extension
 * (extensions/provider-connect) hands that sign-in to the server. This page
 * only mints a ticket, gives it to the extension, and watches for the result:
 * it never sees a panel token, and drops the ticket's secret once it is sent.
 */

/** Why Connect is switched off on a server that shows sample data. */
export const CONNECT_LIVE_ONLY = 'Connect works in live mode.';

export type BrowserSession = Extract<UpstreamAuthView, { method: 'browser_session' }>;

export const browserSession = (upstream: Pick<Upstream, 'auth'>): BrowserSession | undefined =>
  upstream.auth.method === 'browser_session' ? upstream.auth : undefined;

/** A browser sign-in that is missing or was ended by the panel: nothing is read from the panel until the owner connects again. */
export const needsConnect = (upstream: Pick<Upstream, 'auth'>): boolean => browserSession(upstream)?.state === 'needs_connect';

/** "Connect" the first time, "Connect again" after a sign-in was handed over before. */
export const connectLabel = (auth: BrowserSession): string => auth.connectedAt ? 'Connect again' : 'Connect';

/** "owner@example.com · connected 3 h ago": which account, and since when. */
export function browserSignInDetail(auth: BrowserSession): string {
  return [auth.account, auth.connectedAt && `connected ${relative(auth.connectedAt)}`].filter(Boolean).join(' · ');
}

/** Whether the sign-in stays in the owner's Chrome, and the panel is read through it (BrowserRelay). */
export const keptInChrome = (auth: BrowserSession): boolean => auth.keptIn === 'chrome';

/** The version of the Connect extension that can keep a sign-in in Chrome. */
export const CHROME_RELAY_VERSION = '0.2.0';

/** Whether extension version `version` is older than `wanted` (dotted numbers). An unknown version counts as older. */
export function olderThan(version: string | undefined, wanted: string): boolean {
  if (!version) return true;
  const have = version.split('.').map(Number);
  const want = wanted.split('.').map(Number);
  for (let index = 0; index < Math.max(have.length, want.length); index++) {
    const left = have[index] ?? 0;
    const right = want[index] ?? 0;
    if (!Number.isFinite(left)) return true;
    if (left !== right) return left < right;
  }
  return false;
}

/**
 * For a sign-in kept in Chrome that is connected: whether that Chrome is
 * checking in now. Null for any other sign-in.
 */
export function chromeState(auth: BrowserSession): { online: boolean; text: string } | null {
  if (!keptInChrome(auth) || auth.state !== 'connected') return null;
  if (auth.chrome?.online) return { online: true, text: 'Chrome connected' };
  return { online: false, text: auth.chrome?.lastSeenAt ? `Chrome last seen ${relative(auth.chrome.lastSeenAt)}` : 'Chrome not checking in' };
}

/** "Browser sign-in · owner@example.com · connected 3 h ago", or "Kept in Chrome · … · Chrome connected". */
export function browserSignInText(auth: BrowserSession): string {
  return [keptInChrome(auth) ? 'Kept in Chrome' : 'Browser sign-in', browserSignInDetail(auth), chromeState(auth)?.text].filter(Boolean).join(' · ');
}

/** What to show for a browser sign-in that needs connecting: a short title and why. */
export function connectProblem(auth: BrowserSession): { title: string; reason: string } {
  if (auth.connectedAt) return { title: 'Sign in again', reason: auth.reason ?? 'The panel ended this sign-in.' };
  if (keptInChrome(auth)) return { title: 'Not connected yet', reason: auth.reason ?? 'Sign in on the panel in Chrome and pair it with the kineticRouter Connect extension: the sign-in stays in Chrome.' };
  return { title: 'Not connected yet', reason: auth.reason ?? 'Sign in on the panel in Chrome or Brave and send it here with the kineticRouter Connect extension.' };
}

/** Whether this page is one the extension takes a connect from. It answers nothing anywhere else. */
export const connectOriginAllowed = (origin: string = globalThis.location?.origin ?? ''): boolean => PROVIDER_CONNECT_DASHBOARD_ORIGINS.includes(origin);

type ExtensionRuntime = {
  sendMessage(extensionId: string, message: ProviderConnectMessage, callback: (reply: unknown) => void): void;
  lastError?: unknown;
};

/**
 * Chrome and Brave give a page `chrome.runtime.sendMessage` only while some
 * installed extension accepts messages from it, so it may be missing.
 */
function extensionRuntime(): ExtensionRuntime | undefined {
  const runtime = (globalThis as { chrome?: { runtime?: Partial<ExtensionRuntime> } }).chrome?.runtime;
  return runtime && typeof runtime.sendMessage === 'function' ? runtime as ExtensionRuntime : undefined;
}

function isReply(value: unknown): value is ProviderConnectReply {
  if (!value || typeof value !== 'object') return false;
  const reply = value as { ok?: unknown; error?: unknown; version?: unknown };
  if (reply.ok === true) return reply.version === undefined || typeof reply.version === 'string';
  return reply.ok === false && typeof reply.error === 'string';
}

/** How long the extension has to answer before it counts as not installed. */
export const PING_TIMEOUT_MS = 1_500;
const START_TIMEOUT_MS = 5_000;

/**
 * Sends one message to the Connect extension. Resolves with its reply, or
 * null when it is not installed, not allowed on this page, or does not
 * answer in time. Never throws, and never logs the message.
 */
export function sendToExtension(message: ProviderConnectMessage, timeoutMs = PING_TIMEOUT_MS): Promise<ProviderConnectReply | null> {
  const runtime = extensionRuntime();
  if (!runtime) return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    const finish = (reply: ProviderConnectReply | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(reply);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      runtime.sendMessage(PROVIDER_CONNECT_EXTENSION_ID, message, reply => {
        // Reading lastError marks it as handled: no extension with this ID, or it did not answer.
        if (runtime.lastError) { finish(null); return; }
        finish(isReply(reply) ? reply : null);
      });
    } catch {
      finish(null);
    }
  });
}

/** Whether the extension is installed and answering here, and its version. */
export async function findExtension(): Promise<{ installed: boolean; version?: string }> {
  const reply = await sendToExtension({ type: 'kr-connect/ping' });
  return reply?.ok ? { installed: true, version: reply.version } : { installed: false };
}

/** Gives the extension a ticket: it keeps it and opens the panel's sign-in page. */
export function startInExtension(ticket: ConnectTicket): Promise<ProviderConnectReply | null> {
  return sendToExtension({ type: 'kr-connect/start', ticket }, START_TIMEOUT_MS);
}

/**
 * Tells the extension to forget the connect for `ticketId`, if that is the
 * one it holds: a newer connect started from another console tab stays.
 * Best effort.
 */
export function cancelInExtension(ticketId: string): void {
  void sendToExtension({ type: 'kr-connect/cancel', ticketId });
}

const base = '/admin/upstreams';

/**
 * A ticket for one connect (live mode only). Called directly rather than
 * through a mutation, so the secret is never kept in the query cache.
 */
export const mintConnectTicket = (upstreamId: string): Promise<ConnectTicket> =>
  portalApi<ConnectTicket>(`${base}/${encodeURIComponent(upstreamId)}/connect`, { method: 'POST' });

/** Whether the sign-in arrived, read every `pollMs` while it is still awaited. */
export function useConnectStatus(upstreamId: string, ticketId: string | undefined, pollMs: number) {
  return useQuery({
    queryKey: ['upstreams', 'connect', upstreamId, ticketId ?? ''],
    queryFn: ({ signal }) => portalApi<ConnectStatus>(`${base}/${encodeURIComponent(upstreamId)}/connect/${encodeURIComponent(ticketId!)}`, { signal }),
    enabled: Boolean(ticketId),
    refetchInterval: query => query.state.data && query.state.data.state !== 'waiting' ? false : pollMs,
    refetchIntervalInBackground: true,
    staleTime: 0, gcTime: 0, retry: false,
  });
}
