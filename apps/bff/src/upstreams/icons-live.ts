import type { IconFetcher, IconFetchResult } from './icons.js';
import type { SafeFetch } from './safe-fetch.js';

/** A page or an icon is given this long, redirects included. */
const ICON_TIMEOUT_MS = 5_000;

/**
 * Live icons: one public page or image through the guarded fetch (HTTPS,
 * public addresses, redirects followed and checked, at most 3, a 5 s
 * timeout). Reading stops one byte past `limitBytes`, so findIcon can tell
 * an image that is too large from one that just fits, and a long page still
 * gives its first part, where the icon links are.
 */
export class LiveIconFetcher implements IconFetcher {
  constructor(private readonly fetch: SafeFetch) {}

  async get(url: string, limitBytes: number): Promise<IconFetchResult> {
    const response = await this.fetch(url, {
      method: 'GET',
      headers: { accept: 'text/html,application/xhtml+xml,image/svg+xml,image/webp,image/png,image/*;q=0.8,*/*;q=0.5' },
    }, { allowRedirects: true, maxBytes: limitBytes + 1, truncate: true, timeoutMs: ICON_TIMEOUT_MS });
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      body: new Uint8Array(await response.arrayBuffer()),
      url: response.url || url,
    };
  }
}
