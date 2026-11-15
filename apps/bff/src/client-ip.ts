import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';
import type { Context, MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { config } from './config.js';

const requestClient = new AsyncLocalStorage<{ address?: string }>();

/**
 * The caller's address: the single value the trusted proxy forwards when one is
 * configured, otherwise the socket. Undefined for request fixtures without a socket.
 */
export function clientAddress(c: Context): string | undefined {
  const forwarded = config.trustProxy ? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() : undefined;
  if (forwarded) return forwarded;
  try { return getConnInfo(c).remote.address; } catch { return undefined; }
}

/** Keeps the caller's address available to account-service calls made while handling the request. */
export const rememberClientAddress: MiddlewareHandler = (c, next) => {
  const address = clientAddress(c);
  return requestClient.run({ address: address && isIP(address) ? address : undefined }, next);
};

/**
 * Tells the account service which customer a call is for, so its own lockout and
 * rate limits do not treat every portal user as one address. The headers are set,
 * never appended, and only reach an upstream that trusts this service as a proxy.
 */
export function forwardClientAddress(fetcher: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const address = requestClient.getStore()?.address;
    if (!address) return fetcher(input, init);
    const headers = new Headers(init?.headers);
    headers.set('x-forwarded-for', address);
    headers.set('x-real-ip', address);
    return fetcher(input, { ...init, headers });
  };
}
