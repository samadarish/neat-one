import { Resolver as DnsResolver } from 'node:dns/promises';
import type { IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { UpstreamsError } from './errors.js';

/**
 * The only way the provider dashboard reaches outside addresses in live mode
 * (provider panels, their websites for icons, speed tests).
 *
 * - node:https with its own Agent, never a global agent or dispatcher, so
 *   proxy variables are ignored.
 * - HTTPS only, on port 443, or a port the caller names for that provider.
 * - Global unicast addresses only. An IP-literal host is checked before
 *   connecting (the URL parser has already turned forms such as
 *   https://2130706433/ into 127.0.0.1). A host name is checked when the
 *   connection is made, in the Agent's own lookup: every address the name
 *   resolves to must be public, or nothing is contacted.
 * - Names are resolved with DNS queries of its own (dnsResolver), never the
 *   system's getaddrinfo, so a provider whose DNS servers do not answer
 *   cannot hold up the rest of the BFF.
 * - A timeout over the whole request, reply included, and a byte cap on the
 *   reply (after decompression). A generic user agent; nothing about the
 *   owner or this project in any header.
 * - Redirects are followed only when the caller allows it and the request is
 *   a GET or HEAD with no body and no Authorization, New-Api-User, x-api-key
 *   or Cookie header: at most 3, each new address checked like the first.
 *   Otherwise a redirect is an error naming the new address, so a body or a
 *   credential never goes anywhere it was not sent.
 */

export type SafeFetchCallOptions = {
  /** Follow up to 3 redirects, each checked. Honoured only for an unauthenticated GET or HEAD with no body. */
  allowRedirects?: boolean;
  /** Most bytes read from the reply, after decompression. Default 4 MiB. */
  maxBytes?: number;
  /** Past `maxBytes`: false (default) fails the request; true stops reading and returns what was read. */
  truncate?: boolean;
  /** Time for the whole request, reply included. Default 15 s. */
  timeoutMs?: number;
  /** Ports allowed besides 443 for this request: the port saved with the provider's address. */
  ports?: readonly number[];
  /**
   * Called once, when the first chunk of the reply's body arrives (before
   * the rest is read): a model speed test times the first token with it.
   * Not called for a reply without a body, nor for a redirect.
   */
  onFirstByte?: () => void;
  /**
   * Called with each piece of the reply's body as it arrives, decoded (a
   * quick test times the first token of a streamed reply with it). Its own
   * failure never stops the read.
   */
  onChunk?: (chunk: Buffer) => void;
};

export type SafeFetch = (url: string, init?: RequestInit, options?: SafeFetchCallOptions) => Promise<Response>;

/** Every address a host name resolves to. */
export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;

/** The part of a ClientRequest the guarded fetch uses. */
export interface OutgoingRequest {
  on(event: string, listener: (...args: any[]) => void): unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
  end(body?: Buffer): unknown;
  destroy(error?: Error): unknown;
}

/** The part of an IncomingMessage the guarded fetch uses. */
export type IncomingReply = Readable & { statusCode?: number; statusMessage?: string; headers: IncomingHttpHeaders };

/** node:https `request`, or a stand-in for it. */
export type RequestFunction = (options: https.RequestOptions) => OutgoingRequest;

export type SafeFetchOptions = {
  /** Tests only: answers DNS lookups instead of dnsResolver. */
  lookup?: Resolver;
  /** Tests only: stands in for node:https `request`, so no socket is ever opened. */
  request?: RequestFunction;
};

export type SafeFetchFailure = 'ADDRESS_REFUSED' | 'TIMEOUT' | 'TOO_LARGE' | 'REDIRECTED' | 'UNREACHABLE' | 'BAD_REPLY';

/** Why the guarded fetch did not return a reply, worded for the dashboard. */
export class SafeFetchError extends UpstreamsError {
  constructor(
    readonly failure: SafeFetchFailure,
    message: string,
    /** REDIRECTED: the origin the reply pointed to. */
    readonly location?: string,
  ) {
    super(failure === 'ADDRESS_REFUSED' ? 400 : 502, `UPSTREAM_${failure}`, message);
    this.name = 'SafeFetchError';
  }
  /** No connection was ever made (the name not found, the connection refused, a certificate refused): nothing of the request left. */
  notConnected = false;
}

/** An UNREACHABLE failure raised before any connection was made. */
const unconnected = (message: string) => Object.assign(new SafeFetchError('UNREACHABLE', message), { notConnected: true });

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const USER_AGENT = 'Mozilla/5.0 (compatible)';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
/** Headers that make a request authenticated: such a request never follows a redirect. */
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'new-api-user', 'x-api-key'];
/** Headers the guarded fetch sets itself, or that only the connection may set. */
const OWN_HEADERS = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'upgrade', 'expect', 'content-length', 'accept-encoding', 'user-agent']);
/** Names that only mean something on a private network. */
const LOCAL_NAMES = /(^|\.)(localhost|localdomain|local|internal|intranet|lan|home|corp|private|arpa)$/;

// ---------------------------------------------------------------- Addresses

function ipv4Value(text: string): number | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/** IPv4 ranges that are never global unicast: this network, private, shared, loopback, link-local, protocol, documentation, benchmarking, 6to4 relay, multicast, reserved and broadcast. */
const IPV4_REFUSED: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const IPV4_RANGES = IPV4_REFUSED.map(([base, bits]) => {
  const start = ipv4Value(base)!;
  return [start, start + 2 ** (32 - bits) - 1] as const;
});

const globalIpv4 = (value: number) => !IPV4_RANGES.some(([low, high]) => value >= low && value <= high);

/** The eight 16-bit groups of an IPv6 address, or null. */
function ipv6Groups(text: string): number[] | null {
  if (isIP(text) !== 6 || text.includes('%')) return null;
  let value = text.toLowerCase();
  const lastColon = value.lastIndexOf(':');
  const tail = value.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4Value(tail);
    if (v4 === null) return null;
    value = `${value.slice(0, lastColon + 1)}${Math.floor(v4 / 65_536).toString(16)}:${(v4 % 65_536).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...rest].map(group => /^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN);
  return groups.length === 8 && groups.every(Number.isInteger) ? groups : null;
}

/**
 * Whether an address is global unicast: the only kind the dashboard contacts.
 * IPv4 outside the refused ranges; IPv6 inside 2000::/3 except Teredo and the
 * other protocol assignments (2001::/23), documentation (2001:db8::/32,
 * 3fff::/20) and 6to4 (2002::/16). An IPv4-mapped address (::ffff:a.b.c.d)
 * and a NAT64 address with the well-known prefix (64:ff9b::a.b.c.d) are judged
 * by the IPv4 address inside them: a NAT64 gateway connects to exactly that
 * address. Networks that only have IPv6 (many mobile networks and hotspots)
 * answer a name that has only IPv4 addresses with such an address through
 * DNS64, so refusing the prefix would refuse every IPv4-only panel there. The local-use NAT64 prefix
 * (64:ff9b:1::/48), unique-local, link-local, multicast, loopback and
 * unspecified addresses are outside 2000::/3 and refused.
 */
export function isGlobalAddress(address: string): boolean {
  const text = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  const kind = isIP(text);
  if (kind === 4) {
    const value = ipv4Value(text);
    return value !== null && globalIpv4(value);
  }
  if (kind !== 6) return false;
  const groups = ipv6Groups(text);
  if (!groups) return false;
  const first = groups[0]!, second = groups[1]!;
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) return globalIpv4(groups[6]! * 65_536 + groups[7]!);
  if (first === 0x64 && second === 0xff9b && groups.slice(2, 6).every(group => group === 0)) return globalIpv4(groups[6]! * 65_536 + groups[7]!);
  if ((first & 0xe000) !== 0x2000) return false;
  if (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) return false;
  if (first === 0x2002) return false;
  if (first === 0x3fff && second < 0x1000) return false;
  return true;
}

const bareHost = (hostname: string) => hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

/**
 * Why the dashboard would never contact this address, or null. `ports`: the
 * ports allowed besides 443, or 'any' for an address the owner typed in.
 * IP-literal hosts are judged here; a host name is judged again, by every
 * address it resolves to, when the connection is made.
 */
export function addressProblem(url: URL, ports: readonly number[] | 'any' = []): string | null {
  if (url.protocol !== 'https:') return 'Only HTTPS addresses are contacted.';
  if (url.username || url.password) return 'Addresses with a user name or password in them are not contacted.';
  if (url.port && ports !== 'any' && !ports.includes(Number(url.port))) return `Port ${url.port} is not contacted: only 443, or the port saved with the provider’s address.`;
  const host = bareHost(url.hostname);
  if (isIP(host)) return isGlobalAddress(host) ? null : `${url.hostname} is a private or reserved address, which the dashboard never contacts.`;
  const name = host.toLowerCase().replace(/\.$/, '');
  if (!name.includes('.') || LOCAL_NAMES.test(name)) return `${url.hostname} is not a public host name, so the dashboard does not contact it.`;
  return null;
}

function checkedUrl(input: string, ports: readonly number[]): URL {
  let url: URL;
  try { url = new URL(input); } catch { throw new SafeFetchError('ADDRESS_REFUSED', 'That is not a valid address.'); }
  const problem = addressProblem(url, ports);
  if (problem) throw new SafeFetchError('ADDRESS_REFUSED', problem);
  url.hash = '';
  return url;
}

// ---------------------------------------------------------------- Connecting

const underTests = () => Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
const testsOffline = () => unconnected('Outside requests are switched off while tests run.');

/** One DNS query may take this long, and is tried this many times. */
const DNS_TRY_MS = 2_000;
const DNS_TRIES = 2;
/** The most a lookup of one name may take in all. */
const DNS_LIMIT_MS = 5_000;

/** The part of node:dns's Resolver a lookup uses. */
export type DnsQueries = {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  cancel(): void;
};

/**
 * Resolves a name with DNS queries of its own (c-ares), never the system's
 * getaddrinfo. That one runs on libuv's threadpool (4 threads by default)
 * and cannot be cancelled: a name whose DNS servers do not answer would hold
 * a thread until the system resolver gave up, and a speed test of many
 * addresses would hold them all, while the rest of the BFF (new connections
 * to Sub2API and the databases, file and zlib work) waited behind them.
 * These queries hold no thread, are tried DNS_TRIES times for DNS_TRY_MS
 * each, and are cancelled after DNS_LIMIT_MS in all. IPv4 addresses come
 * first; one family failing still gives the other.
 */
export function dnsResolver(
  make: () => DnsQueries = () => new DnsResolver({ timeout: DNS_TRY_MS, tries: DNS_TRIES }),
  limitMs = DNS_LIMIT_MS,
): Resolver {
  return async hostname => {
    const queries = make();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        queries.cancel();
        reject(unconnected(`The DNS servers of ${hostname} did not answer in time.`));
      }, limitMs);
    });
    try {
      const [v4, v6] = await Promise.race([Promise.allSettled([queries.resolve4(hostname), queries.resolve6(hostname)]), limit]);
      if (v4.status === 'rejected' && v6.status === 'rejected') throw v4.reason;
      return [
        ...(v4.status === 'fulfilled' ? v4.value.map(address => ({ address, family: 4 as const })) : []),
        ...(v6.status === 'fulfilled' ? v6.value.map(address => ({ address, family: 6 as const })) : []),
      ];
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The Agent's lookup: resolves the name, refuses it when any address is not
 * global unicast, and only then lets the connection go ahead. Handles both
 * shapes Node asks for (one address, or every address with `all`).
 */
export function checkingLookup(resolve: Resolver, offline = false): LookupFunction {
  return (hostname, options, callback) => {
    const done = callback as (error: Error | null, address?: string | Array<{ address: string; family: number }>, family?: number) => void;
    resolve(hostname).then(addresses => {
      let chosen: Array<{ address: string; family: number }>;
      try {
        if (!addresses.length) throw unconnected(`${hostname} could not be found.`);
        // One private answer refuses the name, whichever address the connection would have used.
        if (addresses.some(item => !isGlobalAddress(item.address))) throw new SafeFetchError('ADDRESS_REFUSED', `${hostname} points to a private or reserved address, which the dashboard never contacts.`);
        if (offline) throw testsOffline();
        const family = options.family === 4 || options.family === 6 ? options.family : undefined;
        chosen = addresses.filter(item => !family || item.family === family).map(({ address, family: kind }) => ({ address, family: kind }));
        if (!chosen.length) throw unconnected(`${hostname} could not be found.`);
      } catch (error) {
        done(error as Error);
        return;
      }
      if (options.all) done(null, chosen);
      else done(null, chosen[0]!.address, chosen[0]!.family);
    }, (error: unknown) => done(error instanceof SafeFetchError ? error : unconnected(`${hostname} could not be found.`)));
  };
}

/**
 * A failed connection in the dashboard's words. The name not found, the
 * connection refused and a certificate refused at the handshake happen
 * before any of the request is written (`notConnected`); anything else may
 * come after it was sent.
 */
function connectionError(error: unknown): SafeFetchError {
  if (error instanceof SafeFetchError) return error;
  const code = typeof (error as { code?: unknown } | undefined)?.code === 'string' ? (error as { code: string }).code : '';
  if (/^(CERT_|ERR_TLS_CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_)/.test(code)) return unconnected('The address’s HTTPS certificate is not valid.');
  if (/^(ERR_TLS_|ERR_SSL_)/.test(code)) return new SafeFetchError('UNREACHABLE', 'The address’s HTTPS certificate is not valid.');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return unconnected('The host name could not be found.');
  if (code === 'ECONNREFUSED') return unconnected('Could not connect: the host refused the connection.');
  if (code === 'ETIMEDOUT') return new SafeFetchError('TIMEOUT', 'Could not connect: the host did not answer in time.');
  return new SafeFetchError('UNREACHABLE', 'Could not connect: the host did not answer.');
}

function abortError(signal: AbortSignal, timeoutMs: number): SafeFetchError {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === 'TimeoutError'
    ? new SafeFetchError('TIMEOUT', `Timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} s`)
    : new SafeFetchError('UNREACHABLE', 'The request was cancelled.');
}

const tooLarge = (maxBytes: number) => new SafeFetchError('TOO_LARGE', `The reply is larger than ${maxBytes.toLocaleString('en-US')} bytes.`);

// ---------------------------------------------------------------- Requests and replies

type Reply = { status: number; statusText: string; headers: IncomingHttpHeaders; body: Buffer | null; location?: string };
type Limits = { maxBytes: number; truncate: boolean; onFirstByte?: () => void; onChunk?: (chunk: Buffer) => void };

const headerText = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;

function outgoingHeaders(init: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  new Headers(init).forEach((value, name) => { if (!OWN_HEADERS.has(name)) result[name] = value; });
  return result;
}

function bodyBytes(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('The guarded fetch sends only text or bytes.');
}

/** Reads a reply up to the cap, decompressing it on the way (the cap counts what comes out, so a small compressed reply cannot grow past it). */
function readBody(incoming: IncomingReply, limits: Limits): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const encoding = (headerText(incoming.headers['content-encoding']) ?? '').trim().toLowerCase();
    const declared = Number(headerText(incoming.headers['content-length']));
    if (!limits.truncate && (encoding === '' || encoding === 'identity') && declared > limits.maxBytes) {
      incoming.destroy();
      reject(tooLarge(limits.maxBytes));
      return;
    }
    const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip()
      : encoding === 'deflate' ? createInflate()
      : encoding === 'br' ? createBrotliDecompress()
      : encoding === '' || encoding === 'identity' ? undefined
      : null;
    if (decoder === null) {
      incoming.destroy();
      reject(new SafeFetchError('BAD_REPLY', `The reply is encoded as ${encoding.slice(0, 20)}, which is not read.`));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0, done = false;
    const stop = (error: Error | null) => {
      if (done) return;
      done = true;
      if (error) { incoming.destroy(); decoder?.destroy(); reject(error); }
      else resolve(Buffer.concat(chunks, size));
    };
    // The first byte on the wire, before any decoder, whatever the encoding.
    const first = limits.onFirstByte;
    if (first) incoming.once('data', () => { try { first(); } catch { /* The caller's own failure is not the reply's. */ } });
    const stream: Readable = decoder ? incoming.pipe(decoder) : incoming;
    let received = false;
    incoming.on('end', () => { received = true; });
    incoming.on('error', () => stop(new SafeFetchError('UNREACHABLE', 'The reply was cut off.')));
    incoming.on('close', () => { if (!received) stop(new SafeFetchError('UNREACHABLE', 'The reply was cut off.')); });
    decoder?.on('error', () => stop(new SafeFetchError('BAD_REPLY', 'The reply could not be decoded.')));
    stream.on('data', (chunk: Buffer) => {
      if (done) return;
      if (limits.onChunk) { try { limits.onChunk(chunk); } catch { /* The caller's own failure is not the reply's. */ } }
      const room = limits.maxBytes - size;
      if (chunk.length <= room) { chunks.push(chunk); size += chunk.length; return; }
      if (!limits.truncate) { stop(tooLarge(limits.maxBytes)); return; }
      chunks.push(chunk.subarray(0, room));
      size += room;
      stop(null);
      incoming.destroy();
      decoder?.destroy();
    });
    stream.on('end', () => stop(null));
    stream.on('close', () => stop(new SafeFetchError('UNREACHABLE', 'The reply was cut off.')));
  });
}

function toResponse(reply: Reply, url: URL, redirected: boolean): Response {
  if (reply.status < 200 || reply.status > 599) throw new SafeFetchError('BAD_REPLY', `The address answered with status ${reply.status}.`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(reply.headers)) {
    if (value === undefined || name === 'content-encoding' || name === 'content-length' || name === 'transfer-encoding') continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      try { headers.append(name, item); } catch { /* A header value a Response cannot hold is left out. */ }
    }
  }
  const bytes = NULL_BODY_STATUSES.has(reply.status) ? null : reply.body;
  if (bytes) headers.set('content-length', String(bytes.length));
  const body = bytes ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer : null;
  const response = new Response(body, { status: reply.status, statusText: /^[\t\x20-\x7e]*$/.test(reply.statusText) ? reply.statusText : '', headers });
  Object.defineProperty(response, 'url', { value: url.href });
  Object.defineProperty(response, 'redirected', { value: redirected });
  return response;
}

type Connection = { request: RequestFunction; agent: https.Agent; lookup: LookupFunction };

function send(connection: Connection, url: URL, method: string, headers: Record<string, string>, body: Buffer | undefined, signal: AbortSignal, timeoutMs: number, limits: Limits): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    let settled = false;
    let request: OutgoingRequest | undefined;
    let incoming: IncomingReply | undefined;
    const finish = (error: Error | null, reply?: Reply) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) {
        incoming?.destroy();
        request?.destroy();
        reject(error);
      } else resolve(reply!);
    };
    const onAbort = () => finish(abortError(signal, timeoutMs));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      request = connection.request({
        protocol: 'https:', hostname: bareHost(url.hostname), port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`, method,
        headers: { ...headers, 'user-agent': USER_AGENT, 'accept-encoding': 'gzip, deflate, br', ...(body ? { 'content-length': String(body.length) } : {}) },
        agent: connection.agent, lookup: connection.lookup,
      });
    } catch (error) {
      finish(connectionError(error));
      return;
    }
    request.on('error', (error: unknown) => finish(connectionError(error)));
    request.on('response', (reply: IncomingReply) => {
      incoming = reply;
      const status = reply.statusCode ?? 0;
      const statusText = reply.statusMessage ?? '';
      const location = REDIRECT_STATUSES.has(status) ? headerText(reply.headers.location) : undefined;
      if (location !== undefined || method === 'HEAD') {
        // A redirect's own body is never read.
        reply.destroy();
        finish(null, { status, statusText, headers: reply.headers, body: null, ...(location !== undefined ? { location } : {}) });
        return;
      }
      readBody(reply, limits).then(bytes => finish(null, { status, statusText, headers: reply.headers, body: bytes }), (error: Error) => finish(error));
    });
    request.end(body);
  });
}

/**
 * Builds the guarded fetch. Under Vitest (or NODE_ENV=test), unless a test
 * stands in for `request`, every check runs as usual but nothing connects:
 * host names are never resolved by the system, and an address that passes
 * the checks is refused with "switched off while tests run".
 */
export function createSafeFetch(options: SafeFetchOptions = {}): SafeFetch {
  const offline = !options.request && underTests();
  const resolve: Resolver = options.lookup ?? (offline ? async () => { throw testsOffline(); } : dnsResolver());
  const lookup = checkingLookup(resolve, offline);
  // Its own Agent: no proxy from the environment, no connection shared with anything else, a fresh connection each time.
  const agent = new https.Agent({ keepAlive: false, lookup });
  const connection: Connection = { request: options.request ?? (requestOptions => https.request(requestOptions)), agent, lookup };

  return async (input, init = {}, call = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = outgoingHeaders(init.headers);
    const body = bodyBytes(init.body);
    const timeoutMs = call.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const limits: Limits = { maxBytes: call.maxBytes ?? DEFAULT_MAX_BYTES, truncate: call.truncate ?? false, ...(call.onFirstByte ? { onFirstByte: call.onFirstByte } : {}), ...(call.onChunk ? { onChunk: call.onChunk } : {}) };
    const ports = call.ports ?? [];
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const followable = Boolean(call.allowRedirects) && (method === 'GET' || method === 'HEAD') && body === undefined
      && !CREDENTIAL_HEADERS.some(name => name in headers);

    let url = checkedUrl(input, ports);
    for (let redirects = 0; ; redirects++) {
      if (offline && isIP(bareHost(url.hostname))) throw testsOffline();
      const reply = await send(connection, url, method, headers, body, signal, timeoutMs, limits);
      if (reply.location === undefined) return toResponse(reply, url, redirects > 0);
      let next: URL;
      try { next = new URL(reply.location, url); } catch { throw new SafeFetchError('BAD_REPLY', 'The address answered with a redirect to an address that is not valid.'); }
      const shown = next.protocol === 'https:' || next.protocol === 'http:' ? next.origin : 'another kind of address';
      if (!followable) throw new SafeFetchError('REDIRECTED', `The address answered with a redirect to ${shown}. If the provider moved, update its address.`, next.origin);
      if (redirects >= MAX_REDIRECTS) throw new SafeFetchError('REDIRECTED', `More than ${MAX_REDIRECTS} redirects, the last one to ${shown}.`, next.origin);
      url = checkedUrl(next.href, ports);
    }
  };
}
