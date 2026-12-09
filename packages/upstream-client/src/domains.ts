/**
 * Domain names, for telling which addresses belong to the same provider: a
 * panel at console.xxx.com can serve its API on api.xxx.com, cf.xxx.com and
 * cdn.xxx.com, and have its main website at xxx.com, or somewhere else entirely.
 */

/** Two-part endings where the name before them is the domain (xxx.com.cn, not com.cn). */
const MULTI_PART_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'com.hk', 'net.hk', 'org.hk', 'com.tw', 'org.tw', 'com.mo',
  'co.uk', 'org.uk', 'ac.uk', 'co.jp', 'ne.jp', 'or.jp', 'com.au', 'net.au', 'org.au', 'com.sg', 'com.my', 'co.kr',
  'co.in', 'com.br', 'co.nz', 'co.id', 'com.vn', 'com.ph', 'com.tr', 'com.mx', 'co.za',
]);

/** Shared hosting, where every customer gets a subdomain: two providers on vercel.app are not the same provider. */
const HOSTING_SUFFIXES = new Set([
  'workers.dev', 'pages.dev', 'vercel.app', 'netlify.app', 'github.io', 'herokuapp.com', 'onrender.com', 'fly.dev',
  'railway.app', 'up.railway.app', 'zeabur.app', 'deno.dev', 'hf.space', 'azurewebsites.net', 'run.app', 'appspot.com',
  'web.app', 'firebaseapp.com', 'koyeb.app', 'replit.app', 'glitch.me', 'sealos.run',
]);

export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}

export function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return url; }
}

const isIp = (host: string) => /^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[');

/** The name a business registers: cdn.xxx.com → xxx.com, api.xxx.com.cn → xxx.com.cn, a.vercel.app → a.vercel.app. */
export function registrableDomain(host: string): string {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (!name.includes('.') || isIp(name)) return name;
  const labels = name.split('.');
  for (let take = Math.min(3, labels.length - 1); take >= 2; take--) {
    const suffix = labels.slice(-take).join('.');
    if (HOSTING_SUFFIXES.has(suffix) || MULTI_PART_SUFFIXES.has(suffix)) return labels.slice(-(take + 1)).join('.');
  }
  return labels.slice(-2).join('.');
}

/** A first guess at the provider's main website from one of its addresses: its domain at the root. */
export function guessWebsite(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || !host.includes('.') || isIp(host)) return null;
    return `https://${registrableDomain(host)}`;
  } catch { return null; }
}
