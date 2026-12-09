/**
 * Cloudflare in front of a panel can answer in its place: its edge challenge
 * (a managed challenge, Bot Fight Mode or Under Attack mode), which a server
 * cannot pass because its clearance is tied to one browser, or its block and
 * rate-limit pages (errors 1006-1020). Either way the panel never saw the
 * request, so a read would otherwise look like a refused token or a wrong
 * address.
 *
 * Every reply through Cloudflare says `server: cloudflare`, and its
 * JavaScript detections put `/cdn-cgi/challenge-platform/scripts/jsd/` into
 * the panel's own pages, so neither alone means Cloudflare answered: a
 * panel's own error page (a 503 for maintenance, say) is left to the usual
 * HTTP-status and web-page messages.
 */

export const CLOUDFLARE_CHALLENGE = 'This panel is behind Cloudflare’s bot check, which the server cannot pass. Ask the provider to let the server through, or use another of its addresses.';
export const CLOUDFLARE_BLOCKED = 'Cloudflare in front of this panel blocked or rate-limited the server, so the panel never saw the request. Try again later, or ask the provider to let the server through.';

/** Words only Cloudflare's challenge pages carry. */
const CHALLENGE_PAGE = /cf_chl_|cf-chl-|cf-browser-verification|\/challenge-platform\/h\/[a-z]\/orchestrate\/|<title>\s*just a moment/i;
/** The words of its older interstitial, counted only on a page Cloudflare served with a refusing status. */
const INTERSTITIAL = /checking your browser/i;
/** Cloudflare's own block and rate-limit pages (1006-1020): "Access denied | … used Cloudflare to restrict access", "Error 1015". */
const BLOCK_PAGE = /used cloudflare to restrict access|<title>\s*attention required|cf-error-details|\berror(?:\s+code)?:?\s*10(?:0[6-9]|1\d|20)\b/i;

export type CloudflareReply = 'challenge' | 'blocked';

/**
 * What Cloudflare answered in place of the panel, or undefined when the reply
 * is the panel's own: the `cf-mitigated: challenge` header it sets on a
 * challenge, a web page carrying a challenge's markers, or (on a 403, 429 or
 * 503 that Cloudflare served) its interstitial or its block page. A panel's
 * own web page, on a 200 or an error, is not one.
 */
export function cloudflareReplyOf(headers: Headers, status: number, body?: string): CloudflareReply | undefined {
  if (/challenge/i.test(headers.get('cf-mitigated') ?? '')) return 'challenge';
  if (body === undefined || !/^\s*</.test(body)) return undefined;
  if (CHALLENGE_PAGE.test(body)) return 'challenge';
  if (!/cloudflare/i.test(headers.get('server') ?? '')) return undefined;
  if ((status === 403 || status === 429 || status === 503) && INTERSTITIAL.test(body)) return 'challenge';
  if ((status === 403 || status === 429) && BLOCK_PAGE.test(body)) return 'blocked';
  return undefined;
}

/** Whether a reply is Cloudflare's challenge rather than the panel's own answer (see cloudflareReplyOf). */
export function isCloudflareChallenge(headers: Headers, status: number, body?: string): boolean {
  return cloudflareReplyOf(headers, status, body) === 'challenge';
}

/** The message for a reply Cloudflare sent in place of the panel, or undefined for the panel's own. */
export function cloudflareMessage(headers: Headers, status: number, body?: string): string | undefined {
  const reply = cloudflareReplyOf(headers, status, body);
  return reply === 'challenge' ? CLOUDFLARE_CHALLENGE : reply === 'blocked' ? CLOUDFLARE_BLOCKED : undefined;
}

/** Whether a failure's message says Cloudflare answered in place of the panel. */
export const fromCloudflare = (message: string): boolean => message === CLOUDFLARE_CHALLENGE || message === CLOUDFLARE_BLOCKED;

/** Checks a reply without using it up: its body is read from a copy, and only when it is a web page. The message, or undefined. */
export async function cloudflareReply(response: Response): Promise<string | undefined> {
  if (/challenge/i.test(response.headers.get('cf-mitigated') ?? '')) return CLOUDFLARE_CHALLENGE;
  if (!/html/i.test(response.headers.get('content-type') ?? '')) return undefined;
  let body: string;
  try { body = await response.clone().text(); } catch { return undefined; }
  return cloudflareMessage(response.headers, response.status, body);
}
