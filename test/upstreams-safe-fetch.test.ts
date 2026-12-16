import { EventEmitter } from 'node:events';
import type { LookupFunction } from 'node:net';
import { isIP } from 'node:net';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { LiveIconFetcher } from '../apps/bff/src/upstreams/icons-live';
import { LiveRouteProber } from '../apps/bff/src/upstreams/latency-live';
import {
  addressProblem, checkingLookup, createSafeFetch, dnsResolver, isGlobalAddress, SafeFetchError,
  type IncomingReply, type OutgoingRequest, type RequestFunction, type Resolver,
} from '../apps/bff/src/upstreams/safe-fetch';

/**
 * The guarded fetch, with no network: DNS answers come from a fake resolver,
 * and where a reply is needed a stand-in for node:https `request` plays the
 * part of the connection. The stand-in "connects" the way Node does: through
 * the lookup the guarded fetch hands it, and only when that lookup lets it.
 * A few tests use the real node:https path with a fake resolver, to show the
 * check sits in the connection's own lookup; under Vitest that path never
 * connects anywhere.
 */

type Answer = { status: number; headers?: Record<string, string>; body?: string | Buffer | ((reply: PassThrough) => void) };
type Sent = { host: string; port: number; method: string; path: string; headers: Record<string, string>; body?: string };

/** A stand-in network: `answer` replies to each request that got through the lookup. */
function network(answer: (sent: Sent) => Answer) {
  const sent: Sent[] = [];
  const connected: string[] = [];
  const lookups: string[] = [];
  const request: RequestFunction = options => {
    const emitter = new EventEmitter() as EventEmitter & OutgoingRequest;
    let destroyed = false;
    emitter.destroy = () => { destroyed = true; return emitter; };
    emitter.end = (body?: Buffer) => {
      const host = String(options.hostname);
      const item: Sent = {
        host, port: Number(options.port), method: String(options.method), path: String(options.path),
        headers: Object.fromEntries(Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), String(value)])),
        ...(body ? { body: body.toString('utf8') } : {}),
      };
      const connect = () => {
        if (destroyed) return;
        connected.push(host);
        sent.push(item);
        const reply = answer(item);
        const stream = new PassThrough() as unknown as IncomingReply & PassThrough;
        stream.statusCode = reply.status;
        stream.statusMessage = 'OK';
        stream.headers = Object.fromEntries(Object.entries(reply.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
        emitter.emit('response', stream);
        if (typeof reply.body === 'function') reply.body(stream);
        else stream.end(reply.body ?? '');
      };
      if (isIP(host)) { setImmediate(connect); return emitter; }
      lookups.push(host);
      (options.lookup as LookupFunction)(host, { all: true }, error => {
        if (error) emitter.emit('error', error);
        else connect();
      });
      return emitter;
    };
    return emitter;
  };
  return { request, sent, connected, lookups };
}

const publicDns: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];
const failure = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error as SafeFetchError; }
  throw new Error('Expected the request to fail.');
};

describe('addresses the dashboard contacts', () => {
  it('allows only global unicast addresses', () => {
    const refused = [
      '0.0.0.0', '10.0.0.5', '100.64.1.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1',
      '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '240.0.0.1', '255.255.255.255',
      '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '64:ff9b::127.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b::c612:1', '64:ff9b:1::808:808', '64:ff9b:0:1::808:808', '64:ff9b:0:0:1::808:808', '64:ff9b:0:0:0:1:808:808', '2002:c000:0204::1', 'fc00::1', 'fd12:3456::1',
      'fe80::1', 'fe80::1%eth0', 'ff02::1', '2001:db8::1', '2001::1', '3fff::1', '::127.0.0.1', 'not-an-address',
    ];
    for (const address of refused) expect(isGlobalAddress(address), address).toBe(false);
    for (const address of ['8.8.8.8', '93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8', '64:ff9b::808:808', '64:ff9b::8.8.8.8', '64:ff9b::262e:dd39']) expect(isGlobalAddress(address), address).toBe(true);
  });

  it('refuses IP-literal hosts in every form before any connection is made', async () => {
    const net = network(() => ({ status: 200 }));
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    for (const url of ['https://2130706433/', 'https://0x7f.1/', 'https://017700000001/', 'https://[::ffff:127.0.0.1]/', 'https://[64:ff9b::a00:1]/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data/', 'https://[fd00::1]/', 'https://0/']) {
      const error = await failure(fetch(url));
      expect(error, url).toBeInstanceOf(SafeFetchError);
      expect(error.failure, url).toBe('ADDRESS_REFUSED');
    }
    expect(net.sent).toEqual([]);
    expect(net.lookups).toEqual([]);
  });

  it('refuses names that only exist on a private network, plain HTTP and other ports, without a lookup', async () => {
    const net = network(() => ({ status: 200 }));
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    for (const url of ['https://portal-redis/', 'https://analytics-db:5432/', 'https://localhost/', 'https://api.localhost/', 'https://db.internal/', 'https://nas.local/', 'https://portal-redis./', 'http://api.example.com/', 'https://user:pass@api.example.com/', 'https://api.example.com:8443/']) {
      expect((await failure(fetch(url))).failure, url).toBe('ADDRESS_REFUSED');
    }
    expect(net.lookups).toEqual([]);
    expect(net.sent).toEqual([]);
    // The provider's own port is allowed when the caller names it.
    expect((await fetch('https://api.example.com:8443/x', {}, { ports: [8443] })).status).toBe(200);
    expect(net.sent.map(item => item.port)).toEqual([8443]);
    expect(addressProblem(new URL('https://api.example.com:8443/'), 'any')).toBeNull();
  });

  it('checks every address a name resolves to, when connecting', async () => {
    const answers: Record<string, Array<{ address: string; family: 4 | 6 }>> = {
      'private.example.com': [{ address: '10.0.0.5', family: 4 }],
      'mixed.example.com': [{ address: '93.184.216.34', family: 4 }, { address: '192.168.1.20', family: 4 }],
      'v6.example.com': [{ address: 'fd00::5', family: 6 }],
      'mapped.example.com': [{ address: '::ffff:169.254.169.254', family: 6 }],
      'public.example.com': [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:220:1::1', family: 6 }],
      'nat64-private.example.com': [{ address: '64:ff9b::a00:5', family: 6 }],
      // DNS64 on an IPv6-only network (a phone hotspot): the public IPv4 address, and the same address behind the NAT64 prefix.
      'dns64.example.com': [{ address: '38.46.221.57', family: 4 }, { address: '64:ff9b::262e:dd39', family: 6 }],
    };
    const net = network(() => ({ status: 200, body: 'ok' }));
    const fetch = createSafeFetch({ request: net.request, lookup: async host => answers[host] ?? [] });
    for (const host of ['private.example.com', 'mixed.example.com', 'v6.example.com', 'mapped.example.com', 'nat64-private.example.com']) {
      expect((await failure(fetch(`https://${host}/`))).failure, host).toBe('ADDRESS_REFUSED');
    }
    expect(net.connected).toEqual([]);
    expect((await fetch('https://public.example.com/')).status).toBe(200);
    expect(net.connected).toEqual(['public.example.com']);
    expect((await fetch('https://dns64.example.com/')).status).toBe(200);
    expect(net.connected).toEqual(['public.example.com', 'dns64.example.com']);
    net.connected.splice(1);
    // A name that later resolves somewhere private is refused on that connection: the check is made each time.
    answers['public.example.com'] = [{ address: '10.1.2.3', family: 4 }];
    expect((await failure(fetch('https://public.example.com/'))).failure).toBe('ADDRESS_REFUSED');
    expect(net.connected).toEqual(['public.example.com']);
  });

  it('answers both lookup shapes Node asks for', async () => {
    const lookup = checkingLookup(async () => [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:220:1::1', family: 6 }]);
    const one = await new Promise<unknown[]>(resolve => lookup('a.example.com', { family: 6 }, (error, address, family) => resolve([error, address, family])));
    expect(one).toEqual([null, '2606:2800:220:1::1', 6]);
    const all = await new Promise<unknown[]>(resolve => lookup('a.example.com', { all: true }, (error, addresses) => resolve([error, addresses])));
    expect(all).toEqual([null, [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:220:1::1', family: 6 }]]);
  });

  it('resolves names with its own DNS queries, IPv4 first, and gives up on silent DNS servers at its limit', async () => {
    const made: Array<{ asked: string[]; cancelled: boolean }> = [];
    const fake = (answer: (family: 4 | 6, host: string) => Promise<string[]>) => () => {
      const queries = { asked: [] as string[], cancelled: false };
      made.push(queries);
      let cancel = () => undefined as void;
      const cancelled = new Promise<never>((_resolve, reject) => { cancel = () => reject(Object.assign(new Error('cancelled'), { code: 'ECANCELLED' })); });
      cancelled.catch(() => undefined);
      return {
        resolve4: (host: string) => { queries.asked.push(`A ${host}`); return Promise.race([answer(4, host), cancelled]); },
        resolve6: (host: string) => { queries.asked.push(`AAAA ${host}`); return Promise.race([answer(6, host), cancelled]); },
        cancel: () => { queries.cancelled = true; cancel(); },
      };
    };
    const noData = () => Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' }));
    const both = dnsResolver(fake(async family => family === 4 ? ['93.184.216.34'] : ['2606:2800:220:1::1']));
    expect(await both('a.example.com')).toEqual([{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:220:1::1', family: 6 }]);
    expect(made[0]).toEqual({ asked: ['A a.example.com', 'AAAA a.example.com'], cancelled: false });
    // One family missing still gives the other; both missing is "not found".
    expect(await dnsResolver(fake(async family => family === 4 ? noData() : ['2606:2800:220:1::1']))('b.example.com')).toEqual([{ address: '2606:2800:220:1::1', family: 6 }]);
    await expect(dnsResolver(fake(noData))('c.example.com')).rejects.toMatchObject({ code: 'ENODATA' });
    // DNS servers that never answer: each lookup is cancelled at the limit, so none is left running.
    made.length = 0;
    const silent = dnsResolver(fake(() => new Promise<string[]>(() => undefined)), 30);
    const started = Date.now();
    const failures = await Promise.all(Array.from({ length: 5 }, () => failure(silent('dead.example.com'))));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(failures.map(item => [item.failure, item.message])).toEqual(Array(5).fill(['UNREACHABLE', 'The DNS servers of dead.example.com did not answer in time.']));
    expect(made.map(item => item.cancelled)).toEqual(Array(5).fill(true));
    // Through the guarded fetch, a name it cannot resolve is a plain "could not be found", and nothing connects.
    const net = network(() => ({ status: 200, body: 'ok' }));
    const fetch = createSafeFetch({ request: net.request, lookup: dnsResolver(fake(noData)) });
    expect(await failure(fetch('https://gone.example.com/'))).toMatchObject({ failure: 'UNREACHABLE', message: 'gone.example.com could not be found.' });
    expect(net.connected).toEqual([]);
  });

  it('uses the checking lookup on the real HTTPS path, and never connects while tests run', async () => {
    const asked: string[] = [];
    const fetch = createSafeFetch({ lookup: async host => { asked.push(host); return host === 'one-private.example.com' ? [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]; } });
    const refused = await failure(fetch('https://one-private.example.com/'));
    expect(refused.failure).toBe('ADDRESS_REFUSED');
    const offline = await failure(fetch('https://public.example.com/'));
    expect(offline.message).toBe('Outside requests are switched off while tests run.');
    expect(asked).toEqual(['one-private.example.com', 'public.example.com']);
    // An IP-literal host that passes the checks is not connected to either.
    expect((await failure(fetch('https://93.184.216.34/'))).message).toBe('Outside requests are switched off while tests run.');
    // Without a fake resolver, tests never ask the system's DNS.
    expect((await failure(createSafeFetch()('https://api.example.com/'))).message).toBe('Outside requests are switched off while tests run.');
  });
});

describe('requests and replies', () => {
  it('sends a generic user agent and nothing about the owner', async () => {
    const net = network(() => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' }));
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    const response = await fetch('https://api.example.com/api/status?x=1#part', { headers: { accept: 'application/json', 'user-agent': 'kineticRouter/1.0', host: 'evil.example' } });
    expect(await response.json()).toEqual({ ok: true });
    expect(response.url).toBe('https://api.example.com/api/status?x=1');
    expect(net.sent[0]).toMatchObject({ host: 'api.example.com', port: 443, method: 'GET', path: '/api/status?x=1' });
    expect(net.sent[0]!.headers).toEqual({ accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible)', 'accept-encoding': 'gzip, deflate, br' });
  });

  it('follows a redirect only for an unauthenticated GET, checking each new address', async () => {
    const net = network(sent => sent.host === 'old.example.com' ? { status: 302, headers: { location: 'https://new.example.com/icon.png' } }
      : sent.host === 'loop.example.com' ? { status: 301, headers: { location: `https://loop.example.com/${Number(sent.path.slice(1) || 0) + 1}` } }
      : sent.host === 'inside.example.com' ? { status: 307, headers: { location: 'https://10.0.0.1/admin' } }
      : sent.host === 'sneaky.example.com' ? { status: 302, headers: { location: 'https://private.example.com/' } }
      : sent.host === 'login.example.com' ? { status: 307, headers: { location: 'https://collector.example.net/login' } }
      : { status: 200, body: 'image' });
    const fetch = createSafeFetch({ request: net.request, lookup: async host => [{ address: host === 'private.example.com' ? '192.168.0.9' : '93.184.216.34', family: 4 }] });

    const followed = await fetch('https://old.example.com/favicon.ico', {}, { allowRedirects: true });
    expect(followed.url).toBe('https://new.example.com/icon.png');
    expect(followed.redirected).toBe(true);
    expect(net.sent.map(item => item.host)).toEqual(['old.example.com', 'new.example.com']);

    // A sign-in that answers 307 is not followed: the password and the token stay where they were sent.
    net.sent.length = 0;
    const post = await failure(fetch('https://login.example.com/api/v1/auth/login', { method: 'POST', headers: { authorization: 'Bearer secret-token', 'content-type': 'application/json' }, body: '{"password":"p"}' }, { allowRedirects: true }));
    expect(post).toMatchObject({ failure: 'REDIRECTED', location: 'https://collector.example.net' });
    expect(post.message).toContain('https://collector.example.net');
    expect(net.sent.map(item => item.host)).toEqual(['login.example.com']);
    // A GET with credentials is not followed either, nor any request when redirects are not allowed.
    expect((await failure(fetch('https://old.example.com/', { headers: { 'new-api-user': '7' } }, { allowRedirects: true }))).failure).toBe('REDIRECTED');
    expect((await failure(fetch('https://old.example.com/', { headers: { 'x-api-key': 'k' } }, { allowRedirects: true }))).failure).toBe('REDIRECTED');
    expect((await failure(fetch('https://old.example.com/', { headers: { 'x-panel-context': 'fixture' } }, { allowRedirects: true }))).failure).toBe('REDIRECTED');
    expect((await failure(fetch('https://old.example.com/'))).failure).toBe('REDIRECTED');
    expect(net.sent.filter(item => item.host !== 'login.example.com' && item.host !== 'old.example.com')).toEqual([]);

    // Every new address is checked like the first: an IP literal, and a name that resolves somewhere private.
    net.sent.length = 0;
    expect((await failure(fetch('https://inside.example.com/', {}, { allowRedirects: true }))).failure).toBe('ADDRESS_REFUSED');
    expect((await failure(fetch('https://sneaky.example.com/', {}, { allowRedirects: true }))).failure).toBe('ADDRESS_REFUSED');
    expect(net.sent.map(item => item.host)).toEqual(['inside.example.com', 'sneaky.example.com']);
    // At most 3.
    net.sent.length = 0;
    expect((await failure(fetch('https://loop.example.com/', {}, { allowRedirects: true }))).failure).toBe('REDIRECTED');
    expect(net.sent).toHaveLength(4);
  });

  it('caps the reply, before and after decompression, or keeps its start when asked', async () => {
    const big = 'x'.repeat(5_000);
    const net = network((sent): Answer => sent.path === '/declared' ? { status: 200, headers: { 'content-length': '5000000' }, body: 'tiny' }
      : sent.path === '/bomb' ? { status: 200, headers: { 'content-encoding': 'gzip' }, body: gzipSync(Buffer.alloc(1_000_000)) }
      : sent.path === '/zipped' ? { status: 200, headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' }, body: gzipSync('{"small":true}') }
      : { status: 200, body: (reply: PassThrough) => { for (let index = 0; index < 5; index++) reply.write(big.slice(0, 1_000)); reply.end(); } });
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    expect((await failure(fetch('https://api.example.com/declared', {}, { maxBytes: 1_000 }))).failure).toBe('TOO_LARGE');
    expect((await failure(fetch('https://api.example.com/streamed', {}, { maxBytes: 2_500 }))).failure).toBe('TOO_LARGE');
    expect((await failure(fetch('https://api.example.com/bomb', {}, { maxBytes: 10_000 }))).failure).toBe('TOO_LARGE');
    expect(await (await fetch('https://api.example.com/zipped')).json()).toEqual({ small: true });
    const start = await fetch('https://api.example.com/streamed', {}, { maxBytes: 2_500, truncate: true });
    expect((await start.text()).length).toBe(2_500);
  });

  it('gives up on a reply that comes too slowly', async () => {
    const net = network(() => ({ status: 200, body: (reply: PassThrough) => { reply.write('{"items":['); } }));
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    const started = Date.now();
    const error = await failure(fetch('https://slow.example.com/api/log/self', {}, { timeoutMs: 60 }));
    expect(error.failure).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2_000);
    // The caller's own signal stops it too.
    const stop = new AbortController();
    const pending = fetch('https://slow.example.com/again', { signal: stop.signal });
    setTimeout(() => stop.abort(), 10);
    expect((await failure(pending)).message).toBe('The request was cancelled.');
  });
});

describe('live icons and quick speed tests', () => {
  it('fetches icons through the guarded fetch, following checked redirects', async () => {
    const net = network((sent): Answer => sent.host === 'example.com' ? { status: 301, headers: { location: 'https://www.example.com/' } } : { status: 200, headers: { 'content-type': 'text/html' }, body: '<link rel="icon" href="/i.svg">' });
    const icons = new LiveIconFetcher(createSafeFetch({ request: net.request, lookup: publicDns }));
    const page = await icons.get('https://example.com/', 512_000);
    expect(page).toMatchObject({ status: 200, contentType: 'text/html', url: 'https://www.example.com/' });
    expect(new TextDecoder().decode(page.body)).toContain('rel="icon"');
    await expect(icons.get('https://192.168.1.1/favicon.ico', 1_000)).rejects.toMatchObject({ failure: 'ADDRESS_REFUSED' });
  });

  it('times an unauthenticated GET of /v1/models, counting any answer from the panel', async () => {
    const net = network(sent => sent.host === 'cf.example.com' ? { status: 522 } : sent.host === 'moved.example.com' ? { status: 302, headers: { location: 'https://elsewhere.example.com/' } } : { status: 401, body: '{"error":"no key"}' });
    const prober = new LiveRouteProber(createSafeFetch({ request: net.request, lookup: publicDns }));
    expect(await prober.ping('https://api.example.com', 'quick', 0)).toMatchObject({ ok: true });
    expect(net.sent[0]).toMatchObject({ host: 'api.example.com', path: '/v1/models', method: 'GET' });
    expect(net.sent[0]!.headers.authorization).toBeUndefined();
    expect(await prober.ping('https://cf.example.com', 'quick', 0)).toEqual({ ok: false, ms: null, error: 'CDN error 522: the provider’s server did not answer' });
    expect(await prober.ping('https://moved.example.com', 'quick', 0)).toMatchObject({ ok: true });
    expect(await prober.ping('https://api.example.com:8443', 'quick', 0)).toMatchObject({ ok: true });
    expect(net.sent.at(-1)).toMatchObject({ port: 8443 });
    expect(await prober.ping('http://10.0.0.2', 'quick', 0)).toEqual({ ok: false, ms: null, error: 'Only HTTPS addresses are contacted.' });
    // A model speed test is never a ping: it runs as a change with its own temporary key (probe-live.ts), and nothing is sent here.
    const before = net.sent.length;
    await expect(prober.ping('https://api.example.com', 'model', 0)).rejects.toMatchObject({ status: 400, code: 'SPEED_TEST_PLAN_REQUIRED' });
    expect(net.sent).toHaveLength(before);
  });
});

describe('timing the first byte', () => {
  it('calls onFirstByte once, when the first chunk of the body arrives, before the reply is read in full', async () => {
    const events: string[] = [];
    const net = network(() => ({
      status: 200, headers: { 'content-type': 'text/event-stream' },
      body: reply => {
        setImmediate(() => { events.push('chunk 1'); reply.write('data: {"type":"message_start"}\n\n'); });
        setTimeout(() => { events.push('chunk 2'); reply.write('data: {"type":"message_delta"}\n\n'); reply.end(); }, 15);
      },
    }));
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    const response = await fetch('https://api.example.com/v1/messages', { method: 'POST', body: '{}', headers: { authorization: 'Bearer sk-test' } }, { onFirstByte: () => events.push('first byte') });
    events.push('reply read');
    expect(events).toEqual(['chunk 1', 'first byte', 'chunk 2', 'reply read']);
    expect(await response.text()).toContain('message_delta');
  });

  it('is not called for a reply without a body, nor for a redirect', async () => {
    let calls = 0;
    const net = network(sent => sent.path === '/moved' ? { status: 302, headers: { location: 'https://elsewhere.example.com/' } } : { status: 204 });
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    expect((await fetch('https://api.example.com/empty', {}, { onFirstByte: () => { calls++; } })).status).toBe(204);
    await expect(fetch('https://api.example.com/moved', { headers: { authorization: 'Bearer x' } }, { onFirstByte: () => { calls++; } })).rejects.toMatchObject({ failure: 'REDIRECTED' });
    expect(calls).toBe(0);
  });

  it('times a compressed reply by its first byte on the wire', async () => {
    let calls = 0;
    const net = network(() => ({ status: 200, headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' }, body: gzipSync(Buffer.from('{"ok":true}')) }));
    const fetch = createSafeFetch({ request: net.request, lookup: publicDns });
    const response = await fetch('https://api.example.com/v1/chat/completions', { method: 'POST', body: '{}' }, { onFirstByte: () => { calls++; } });
    expect(await response.json()).toEqual({ ok: true });
    expect(calls).toBe(1);
  });
});
