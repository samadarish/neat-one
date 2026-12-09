import { deflateSync } from 'node:zlib';
import type { IconFetchResult, IconFetcher } from '../icons.js';

/**
 * The demo providers' main websites, so icon lookup runs end to end without
 * contacting anything. Each one shows a different way sites declare an icon:
 *
 * - Harbor Relay: panel at api.harbor-relay.example, site at harbor-relay.example, <link rel="icon"> to an SVG.
 * - Lumen API: the website (lumen-ai.example) is on another domain from the panel (lumenapi.example); its icon is on a static host.
 * - Orbit Gate: no icon anywhere, so the dashboard shows a letter badge.
 * - Cobalt Hub: no <link>, only /favicon.ico (a real ICO file).
 * - Pine Proxy: a 16 px and a 64 px icon; the 64 px one is chosen. Its panel rejects the sign-in, but the public site still answers.
 */
type Resource = { type: string; body: string | Uint8Array };

const page = (title: string, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body><h1>${title}</h1></body></html>`;

const harborMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1d4ed8"/><path d="M32 11v17M24 19h16" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/><path d="M11 37c5.25 0 5.25-4 10.5-4s5.25 4 10.5 4 5.25-4 10.5-4 5.25 4 10.5 4" fill="none" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/><path d="M11 48c5.25 0 5.25-4 10.5-4s5.25 4 10.5 4 5.25-4 10.5-4 5.25 4 10.5 4" fill="none" stroke="#93c5fd" stroke-width="4.5" stroke-linecap="round"/></svg>`;
const lumenMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#292524"/><circle cx="32" cy="32" r="11" fill="#fbbf24"/><path d="M32 7v7M32 50v7M7 32h7M50 32h7M14.3 14.3l5 5M44.7 44.7l5 5M14.3 49.7l5-5M44.7 19.3l5-5" stroke="#fbbf24" stroke-width="4.5" stroke-linecap="round"/></svg>`;
const pineMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#14532d"/><path d="M32 9 18 29h8L15 45h34L38 29h8z" fill="#4ade80"/><rect x="29" y="45" width="6" height="10" rx="1.5" fill="#d97706"/></svg>`;
const pineTiny = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#166534"/></svg>`;

/** A 32×32 PNG: a cobalt rounded square with a white ring and dot, wrapped as a .ico file. */
function cobaltIco(): Uint8Array {
  const size = 32;
  const rows: number[] = [];
  for (let y = 0; y < size; y++) {
    rows.push(0); // no filter
    for (let x = 0; x < size; x++) {
      const cx = x + 0.5 - 16, cy = y + 0.5 - 16, distance = Math.hypot(cx, cy);
      const corner = Math.hypot(Math.max(Math.abs(cx) - 9, 0), Math.max(Math.abs(cy) - 9, 0));
      const inside = corner <= 7;
      const white = (distance >= 6.5 && distance <= 10) || distance <= 3;
      if (!inside) rows.push(0, 0, 0, 0);
      else if (white) rows.push(255, 255, 255, 255);
      else rows.push(0, 71, 171, 255);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (bytes: Uint8Array) => { let c = 0xffffffff; for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length), view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc(out.slice(4, 8 + data.length)));
    return out;
  };
  const header = new Uint8Array(13), headerView = new DataView(header.buffer);
  headerView.setUint32(0, size); headerView.setUint32(4, size);
  header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from(rows))), chunk('IEND', new Uint8Array())]);
  const ico = new Uint8Array(22 + png.length), view = new DataView(ico.buffer);
  view.setUint16(2, 1, true); view.setUint16(4, 1, true); // icon, one image
  ico.set([size, size, 0, 0], 6);
  view.setUint16(10, 1, true); view.setUint16(12, 32, true);
  view.setUint32(14, png.length, true); view.setUint32(18, 22, true);
  ico.set(png, 22);
  return ico;
}

export const demoSites: Record<string, Record<string, Resource>> = {
  'harbor-relay.example': {
    '/': { type: 'text/html; charset=utf-8', body: page('Harbor Relay', `<link rel="icon" type="image/svg+xml" href="/assets/harbor-mark.svg">`) },
    '/assets/harbor-mark.svg': { type: 'image/svg+xml', body: harborMark },
  },
  'lumen-ai.example': {
    '/': { type: 'text/html', body: page('Lumen API', `<link rel='apple-touch-icon' href='https://static.lumenapi.example/touch.svg'><link rel='shortcut icon' type='image/svg+xml' href='https://static.lumenapi.example/lumen.svg'>`) },
  },
  'static.lumenapi.example': {
    '/lumen.svg': { type: 'image/svg+xml', body: lumenMark },
    '/touch.svg': { type: 'image/svg+xml', body: lumenMark },
  },
  'orbitgate.example': {
    '/': { type: 'text/html', body: page('Orbit Gate') },
  },
  'cobalt-hub.example': {
    '/': { type: 'text/html', body: page('Cobalt Hub') },
    // Served with a vague type, as many sites do; the bytes decide.
    '/favicon.ico': { type: 'application/octet-stream', body: cobaltIco() },
  },
  'pine-proxy.example': {
    '/': { type: 'text/html', body: page('Pine Proxy', `<link rel="icon" sizes="16x16" href="/icons/16.svg"><link rel="icon" sizes="64x64" href="/icons/64.svg">`) },
    '/icons/16.svg': { type: 'image/svg+xml', body: pineTiny },
    '/icons/64.svg': { type: 'image/svg+xml', body: pineMark },
  },
};

/** Answers from the demo websites above, with a short delay; anything else is a 404. */
export class FixtureIconFetcher implements IconFetcher {
  constructor(private readonly latencyMs: () => number = () => 120 + Math.random() * 200) {}

  async get(url: string, limitBytes: number): Promise<IconFetchResult> {
    const delay = this.latencyMs();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    const parsed = new URL(url);
    const resource = demoSites[parsed.hostname]?.[parsed.pathname];
    if (!resource) return { status: 404, contentType: 'text/html', body: new Uint8Array(), url };
    const body = typeof resource.body === 'string' ? new TextEncoder().encode(resource.body) : resource.body;
    return { status: 200, contentType: resource.type, body: body.slice(0, limitBytes + 1), url };
  }
}
