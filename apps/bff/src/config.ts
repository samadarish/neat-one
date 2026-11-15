const readBoolean = (value: string | undefined, fallback = false) => {
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
};

const readInteger = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const readList = (value: string | undefined) => [...new Set((value ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean))];

const nodeEnv = process.env.NODE_ENV ?? 'development';
const portalOrigin = process.env.PORTAL_ORIGIN ?? 'http://localhost:5174';
const sessionKey = process.env.SESSION_ENCRYPTION_KEY
  ?? (nodeEnv === 'production' ? '' : 'kineticrouter-local-development-session-key');

if (!sessionKey || sessionKey.length < 32) {
  throw new Error('SESSION_ENCRYPTION_KEY must contain at least 32 characters.');
}
if (nodeEnv === 'production' && /(replace|generate|change.?me|random.?secret)/i.test(sessionKey)) {
  throw new Error('SESSION_ENCRYPTION_KEY must be generated; the example placeholder is not allowed.');
}

const defaultPublicSiteOrigins = nodeEnv === 'production'
  ? [PRODUCTION_ORIGINS.publicSite, 'https://www.kineticrouter.com']
  : ['http://localhost:3000', 'http://127.0.0.1:3000'];
const configuredPublicSiteOrigins = readList(process.env.PUBLIC_SITE_ORIGINS);
const publicSiteOrigins = (configuredPublicSiteOrigins.length ? configuredPublicSiteOrigins : defaultPublicSiteOrigins)
  .map((value) => new URL(value).origin);

// Account tokens and API keys travel to these addresses, so anything other than
// HTTPS, or HTTP to a host inside the deployment, stops the service at start.
const upstreamUrl = (name: string, value: string) => {
  let url: URL | undefined;
  try { url = new URL(value); } catch { /* Reported below. */ }
  if (!url || !isSafeUpstreamUrl(url)) throw new Error(`${name} must be an HTTPS URL, or an HTTP URL to a private service host, without credentials.`);
  return value.replace(/\/+$/, '');
};
const sub2apiBaseUrl = upstreamUrl('SUB2API_BASE_URL', process.env.SUB2API_BASE_URL || `${PRODUCTION_ORIGINS.api}/api/v1`);

export const config = {
  nodeEnv,
  production: nodeEnv === 'production',
  port: readInteger(process.env.PORT, 3101),
  host: process.env.BFF_HOST ?? (nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1'),
  portalOrigin: new URL(portalOrigin).origin,
  sub2apiBaseUrl,
  // Google sign-in can stay on the public address when the other calls use a private one.
  sub2apiOauthBaseUrl: upstreamUrl('SUB2API_OAUTH_BASE_URL', process.env.SUB2API_OAUTH_BASE_URL || sub2apiBaseUrl),
  // Where Playground sends model requests. Customers are always shown the public address.
  sub2apiInferenceBaseUrl: upstreamUrl('SUB2API_INFERENCE_BASE_URL', process.env.SUB2API_INFERENCE_BASE_URL || OPENAI_API_BASE_URL),
  // Sends each customer's address to the account service. Only useful when that
  // service is reached directly and trusts this one as a proxy.
  forwardClientIp: readBoolean(process.env.SUB2API_FORWARD_CLIENT_IP),
  sessionCookieName: process.env.SESSION_COOKIE_NAME ?? (nodeEnv === 'production' ? '__Host-kr_session' : 'kr_session'),
  sessionEncryptionKey: sessionKey,
  sessionTtlSeconds: readInteger(process.env.SESSION_TTL_SECONDS, 7 * 24 * 60 * 60),
  redisUrl: process.env.REDIS_URL ?? '',
  trustProxy: readBoolean(process.env.TRUST_PROXY),
  enableKeyWrites: readBoolean(process.env.ENABLE_KEY_WRITES),
  enableProfileWrites: readBoolean(process.env.ENABLE_PROFILE_WRITES),
  enableRedeemWrites: readBoolean(process.env.ENABLE_REDEEM_WRITES),
  enableAnnouncementWrites: readBoolean(process.env.ENABLE_ANNOUNCEMENT_WRITES),
  enableEmailSignup: readBoolean(process.env.ENABLE_EMAIL_SIGNUP),
  enableGoogleSignin: readBoolean(process.env.ENABLE_GOOGLE_SIGNIN),
  publicSiteOrigins,
  logLevel: process.env.LOG_LEVEL ?? 'info',
  serverTimezone: process.env.SERVER_TIMEZONE ?? 'Asia/Kolkata',
  analyticsEnabled: readBoolean(process.env.ANALYTICS_ENABLED, nodeEnv !== 'production'),
  analyticsDatabaseUrl: process.env.ANALYTICS_DATABASE_URL ?? '',
  playgroundDatabaseUrl: process.env.PLAYGROUND_DATABASE_URL ?? '',
  supportDatabaseUrl: process.env.SUPPORT_DATABASE_URL ?? '',
  /**
   * The dashboard's Live traffic feed. Every value here only lowers or raises how often the
   * BFF asks sub2api, per account, while someone is watching. All of an account's tabs and
   * pop-outs share one upstream read. Raise LIVE_TRAFFIC_POLL_SECONDS to send sub2api fewer
   * requests; the console follows the new pace without a release.
   */
  liveTraffic: {
    enabled: readBoolean(process.env.LIVE_TRAFFIC_ENABLED, true),
    pollSeconds: clamp(readInteger(process.env.LIVE_TRAFFIC_POLL_SECONDS, 6), 3, 300),
    /** Failed requests are read on every Nth poll; they change less often than running requests. */
    errorsEvery: clamp(readInteger(process.env.LIVE_TRAFFIC_ERRORS_EVERY, 2), 1, 20),
    pageSize: clamp(readInteger(process.env.LIVE_TRAFFIC_PAGE_SIZE, 30), 5, 100),
    /** After sub2api answers 429, the last figures are held this long before asking again. */
    backoffSeconds: clamp(readInteger(process.env.LIVE_TRAFFIC_BACKOFF_SECONDS, 60), 10, 900),
  },
} as const;
import { OPENAI_API_BASE_URL, PRODUCTION_ORIGINS } from '@kineticrouter/platform-config/origins';
import { isSafeUpstreamUrl } from '@kineticrouter/sub2api-client';
