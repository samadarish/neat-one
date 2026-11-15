import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaygroundClient, Sub2ApiClient, Sub2ApiOnboardingClient, isPrivateServiceHost, isSafeUpstreamUrl } from '@kineticrouter/sub2api-client';
import { clientAddress, forwardClientAddress, rememberClientAddress } from '../apps/bff/src/client-ip';
import { config } from '../apps/bff/src/config';

let socketAddress: string | undefined = '203.0.113.7';
vi.mock('@hono/node-server/conninfo', () => ({ getConnInfo: () => { if (socketAddress === undefined) throw new Error('no socket'); return { remote: { address: socketAddress } }; } }));
afterEach(() => { socketAddress = '203.0.113.7'; (config as { trustProxy: boolean }).trustProxy = false; });

const ok = () => new Response(JSON.stringify({ code: 0, data: {} }), { headers: { 'content-type': 'application/json' } });

/** Runs one account-service call inside a portal request and returns the headers it was sent with. */
async function upstreamHeaders(requestHeaders: Record<string, string> = {}, remember = true) {
  const upstream = vi.fn<typeof fetch>(async () => ok());
  const client = new Sub2ApiClient('https://account.invalid/api/v1', forwardClientAddress(upstream));
  const app = new Hono();
  if (remember) app.use('*', rememberClientAddress);
  app.get('/', async c => { await client.request('user/profile', { headers: { 'X-Forwarded-For': '198.51.100.99' } }, { accessToken: 'token' }); return c.text('done'); });
  expect((await app.request('/', { headers: requestHeaders })).status).toBe(200);
  return new Headers(upstream.mock.calls[0]![1]!.headers);
}

describe('customer address forwarding', () => {
  it('sends the address of the connection, replacing anything already in the headers', async () => {
    const headers = await upstreamHeaders({ 'x-forwarded-for': '192.0.2.50' });
    expect(headers.get('x-forwarded-for')).toBe('203.0.113.7');
    expect(headers.get('x-real-ip')).toBe('203.0.113.7');
    // The call's own headers are untouched.
    expect(headers.get('authorization')).toBe('Bearer token');
    expect(headers.get('accept')).toBe('application/json');
  });

  it('uses the single address a trusted proxy forwards when one is configured', async () => {
    (config as { trustProxy: boolean }).trustProxy = true;
    const headers = await upstreamHeaders({ 'x-forwarded-for': '192.0.2.50, 10.0.0.1' });
    expect(headers.get('x-forwarded-for')).toBe('192.0.2.50');
    expect(headers.get('x-real-ip')).toBe('192.0.2.50');
  });

  it('never forwards a value that is not an address', async () => {
    (config as { trustProxy: boolean }).trustProxy = true;
    const headers = await upstreamHeaders({ 'x-forwarded-for': 'not-an-address; injected=1' });
    // The call keeps its own header; nothing from the request replaces it.
    expect(headers.get('x-forwarded-for')).toBe('198.51.100.99');
    expect(headers.get('x-real-ip')).toBeNull();
  });

  it('adds nothing outside a request or when the caller has no known address', async () => {
    expect((await upstreamHeaders({}, false)).get('x-real-ip')).toBeNull();
    socketAddress = undefined;
    expect((await upstreamHeaders()).get('x-real-ip')).toBeNull();
  });

  it('keeps the address for calls made after the response has been returned', async () => {
    const upstream = vi.fn<typeof fetch>(async () => ok());
    const forward = forwardClientAddress(upstream);
    const app = new Hono();
    app.use('*', rememberClientAddress);
    app.get('/', c => { setTimeout(() => void forward('https://account.invalid/later'), 5); return c.text('done'); });
    await app.request('/');
    await vi.waitFor(() => expect(upstream).toHaveBeenCalled());
    expect(new Headers(upstream.mock.calls[0]![1]!.headers).get('x-real-ip')).toBe('203.0.113.7');
  });

  it('reads the caller address without failing when there is no socket', async () => {
    socketAddress = undefined;
    const app = new Hono();
    let seen: string | undefined = 'unset';
    app.get('/', c => { seen = clientAddress(c); return c.text('done'); });
    await app.request('/');
    expect(seen).toBeUndefined();
  });
});

describe('private upstream addresses', () => {
  it.each(['sub2api', 'localhost', 'api.localhost', 'host.docker.internal', '127.0.0.1', '10.4.0.2', '172.16.0.9', '172.31.255.1', '192.168.1.20', '[::1]', '[fd12:3456::1]'])('treats %s as inside the deployment', host => {
    expect(isPrivateServiceHost(new URL(`http://${host}:8080`).hostname)).toBe(true);
  });

  it.each(['api.kineticrouter.com', 'example.com', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '11.0.0.1', '[2001:db8::1]'])('treats %s as public', host => {
    expect(isPrivateServiceHost(new URL(`http://${host}:8080`).hostname)).toBe(false);
  });

  it('allows plain HTTP only to a private host and never credentials in the URL', () => {
    expect(isSafeUpstreamUrl(new URL('https://api.kineticrouter.com/v1'))).toBe(true);
    expect(isSafeUpstreamUrl(new URL('http://sub2api:8080/v1'))).toBe(true);
    expect(isSafeUpstreamUrl(new URL('http://api.kineticrouter.com/v1'))).toBe(false);
    expect(isSafeUpstreamUrl(new URL('https://user:secret@api.kineticrouter.com/v1'))).toBe(false);
    expect(isSafeUpstreamUrl(new URL('ftp://sub2api/v1'))).toBe(false);
    expect(() => new PlaygroundClient('http://sub2api:8080/v1')).not.toThrow();
    expect(() => new PlaygroundClient('http://gateway.example.com/v1')).toThrow();
    expect(() => new PlaygroundClient('https://gateway.example.com/v1?key=1')).toThrow();
  });

  it('keeps Google sign-in on its own address while other sign-up calls use the private one', async () => {
    const seen: string[] = [];
    const upstream = vi.fn<typeof fetch>(async input => { seen.push(String(input)); return new Response(JSON.stringify({ code: 0, data: { countdown: 60 } }), { headers: { 'content-type': 'application/json' } }); });
    const client = new Sub2ApiOnboardingClient('http://sub2api:8080/api/v1', upstream, 'https://api.kineticrouter.com/api/v1');
    await client.sendVerificationCode('person@example.com');
    await client.googleStart('/dashboard');
    expect(new URL(seen[0]!).origin).toBe('http://sub2api:8080');
    expect(new URL(seen[1]!).origin).toBe('https://api.kineticrouter.com');
    // Without a separate address, everything uses the one given.
    seen.length = 0;
    await new Sub2ApiOnboardingClient('https://api.kineticrouter.com/api/v1', upstream).googleStart('/dashboard');
    expect(new URL(seen[0]!).origin).toBe('https://api.kineticrouter.com');
  });

  it('uses the public addresses unless a private route is configured', () => {
    expect(config.sub2apiOauthBaseUrl).toBe(config.sub2apiBaseUrl);
    expect(config.sub2apiInferenceBaseUrl).toBe('https://api.kineticrouter.com/v1');
    expect(config.forwardClientIp).toBe(false);
  });
});
