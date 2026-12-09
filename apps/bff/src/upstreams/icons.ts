/**
 * Provider icons: the favicon of the provider's main website, so each panel is
 * easy to tell apart. The server fetches it, never the browser: the admin's
 * browser does not contact provider sites, and no third-party favicon service
 * learns which providers you use.
 *
 * Order tried: the main website's <link rel="icon"> tags (best first), then its
 * /favicon.ico, then the same on the panel address. If none is a real image,
 * the dashboard shows a letter badge instead.
 */

import { guessWebsite } from '@kineticrouter/upstream-client';

export type IconFetchResult = { status: number; contentType: string; body: Uint8Array; url: string };

/**
 * Fetches one public page or image. Phase 2's HTTP version: HTTPS only, public
 * addresses only (checked after DNS and again on each redirect, at most 3),
 * a 5 s timeout, and it stops reading past `limitBytes`.
 */
export interface IconFetcher {
  get(url: string, limitBytes: number): Promise<IconFetchResult>;
}

export type ProviderIcon = {
  /** A data: URL, shown only through <img>, so an SVG icon can never run script. */
  dataUrl: string;
  /** Where the image was found. */
  from: string;
  site: 'website' | 'panel';
  fetchedAt: string;
};

export const ICON_MAX_BYTES = 100_000;
export const PAGE_MAX_BYTES = 512_000;
const MAX_CANDIDATES_PER_SITE = 4;
/** Icons are looked up again with a sync once they are this old. */
export const ICON_MAX_AGE_MS = 7 * 86_400_000;

/** An HTTPS address on a public-looking host name, or null. IP literals and local names are refused. */
export function publicHttpsUrl(value: string, base?: string): URL | null {
  let url: URL;
  try { url = new URL(value, base); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(host)) return null;
  return url;
}

/** A first guess at the provider's main website: the panel's domain at its root (cf.xxx.com → xxx.com). */
export function defaultWebsite(baseUrl: string): string | null {
  const guess = guessWebsite(baseUrl);
  return guess && publicHttpsUrl(guess) ? guess : null;
}

function attribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'));
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

const decodeEntities = (value: string) => value.replace(/&amp;/g, '&').replace(/&#x2f;/gi, '/').replace(/&#47;/g, '/').replace(/&quot;/g, '"');

/**
 * The icon links a page declares, best first: SVG, then a 32–96 px icon, then
 * larger ones; a tiny 16 px icon last. Only HTTPS links on public hosts.
 */
export function iconLinks(html: string, pageUrl: string): string[] {
  const found: Array<{ href: string; score: number; order: number }> = [];
  const tags = [...html.slice(0, PAGE_MAX_BYTES).matchAll(/<link\b[^>]*>/gi)].map(match => match[0]);
  tags.forEach((tag, order) => {
    const rel = (attribute(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
    const isIcon = rel.includes('icon'), isTouch = rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed');
    if (!isIcon && !isTouch) return;
    const href = attribute(tag, 'href');
    const url = href ? publicHttpsUrl(decodeEntities(href.trim()), pageUrl) : null;
    if (!url) return;
    const type = (attribute(tag, 'type') ?? '').toLowerCase();
    const sizes = (attribute(tag, 'sizes') ?? '').toLowerCase();
    const size = sizes === 'any' ? 64 : Math.max(0, ...sizes.split(/\s+/).map(item => Number(item.split('x')[0]) || 0));
    let score = isIcon ? 10 : 6;
    if (type.includes('svg') || url.pathname.toLowerCase().endsWith('.svg')) score += 6;
    if (size >= 32 && size <= 96) score += 4;
    else if (size > 96) score += 2;
    else if (size > 0) score -= 2;
    found.push({ href: url.href, score, order });
  });
  const ordered = found.sort((left, right) => right.score - left.score || left.order - right.order).map(item => item.href);
  return ordered.filter((href, index) => ordered.indexOf(href) === index);
}

const ascii = (bytes: Uint8Array, from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));

/** The image type the bytes really are, or null. The server's Content-Type is not trusted. */
export function sniffImage(bytes: Uint8Array): string | null {
  if (bytes.length < 8) return null;
  if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === 'PNG') return 'image/png';
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return 'image/x-icon';
  if (ascii(bytes, 0, 4) === 'GIF8') return 'image/gif';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  const text = new TextDecoder().decode(bytes.slice(0, 2048)).replace(/^﻿/, '').trimStart().toLowerCase();
  if ((text.startsWith('<svg') || text.startsWith('<?xml')) && text.includes('<svg')) return 'image/svg+xml';
  return null;
}

/** Looks for the provider's icon: main website first, then the panel address. Never throws. */
export async function findIcon(fetcher: IconFetcher, website: string | null, baseUrl: string, now: number): Promise<ProviderIcon | null> {
  const sites: Array<{ root: URL; site: ProviderIcon['site'] }> = [];
  for (const [value, site] of [[website, 'website'], [baseUrl, 'panel']] as const) {
    const root = value ? publicHttpsUrl(value) : null;
    if (root && !sites.some(item => item.root.origin === root.origin)) sites.push({ root: new URL('/', root), site });
  }
  const tried = new Set<string>();
  for (const { root, site } of sites) {
    let candidates: string[] = [];
    try {
      const page = await fetcher.get(root.href, PAGE_MAX_BYTES);
      if (page.status < 400 && /html/i.test(page.contentType)) candidates = iconLinks(new TextDecoder().decode(page.body), page.url);
    } catch { /* The site is down: its /favicon.ico may still answer. */ }
    candidates = [...candidates.slice(0, MAX_CANDIDATES_PER_SITE), new URL('/favicon.ico', root).href];
    for (const href of candidates) {
      if (tried.has(href)) continue;
      tried.add(href);
      try {
        const image = await fetcher.get(href, ICON_MAX_BYTES);
        if (image.status >= 400 || image.body.length === 0 || image.body.length > ICON_MAX_BYTES) continue;
        const type = sniffImage(image.body);
        if (!type) continue;
        return { dataUrl: `data:${type};base64,${Buffer.from(image.body).toString('base64')}`, from: image.url, site, fetchedAt: new Date(now).toISOString() };
      } catch { /* Try the next one. */ }
    }
  }
  return null;
}
