// kineticRouter Connect: constants and pure functions.
//
// Nothing here touches the chrome.* API, so test/provider-connect-extension.test.ts
// imports it directly. The values below are copies of the ones in
// packages/portal-contract/src/upstreams.ts (the extension is plain JavaScript
// with no build step and cannot import the contract); the test checks that the
// two stay equal.

/** Fixed by the `key` in manifest.json. */
export const EXTENSION_ID = 'kaenonhiabgpccaiobgbdeaaflppmgoi';

/** The only pages that may start a connect: the console in development and in production. */
export const DEVELOPMENT_DASHBOARD_ORIGIN = 'http://localhost:5174';
export const PRODUCTION_DASHBOARD_ORIGIN = 'https://console.kineticrouter.com';
export const DASHBOARD_ORIGINS = Object.freeze([DEVELOPMENT_DASHBOARD_ORIGIN, PRODUCTION_DASHBOARD_ORIGIN]);

/** The capture route's path prefix; the ticket ID follows it. */
export const CAPTURE_PREFIX = '/portal/v1/upstreams-connect/';
/** How long a ticket lasts on the server. The extension keeps one this long from when it arrives, whatever the clocks say. */
export const TICKET_TTL_MS = 10 * 60_000;
/** The largest capture body the server reads. */
export const MAX_BODY_BYTES = 16 * 1024;

/** Messages a dashboard page sends with chrome.runtime.sendMessage(EXTENSION_ID, message, callback). */
export const MESSAGE = Object.freeze({
  ping: 'kr-connect/ping',
  start: 'kr-connect/start',
  cancel: 'kr-connect/cancel',
});

/** Messages between the popup and the service worker (never accepted from a web page). */
export const POPUP_MESSAGE = Object.freeze({
  state: 'kr-connect-popup/state',
  send: 'kr-connect-popup/send',
  cancel: 'kr-connect-popup/cancel',
  openLogin: 'kr-connect-popup/open-login',
  relays: 'kr-connect-popup/relays',
  stopRelay: 'kr-connect-popup/stop-relay',
});

// BrowserRelay: copies of the contract's values (PROVIDER_RELAY_* in
// packages/portal-contract/src/upstreams.ts). The test checks they stay equal.

/** The relay routes' path prefix: `${prefix}poll` and `${prefix}result`, on the console's own origin. */
export const RELAY_PREFIX = '/portal/v1/upstreams-relay/';
/** How long the server holds a poll open waiting for work. */
export const RELAY_POLL_WAIT_MS = 20_000;
/** The largest panel reply passed back to the server. */
export const RELAY_MAX_REPLY_BYTES = 8 * 1024 * 1024;
/** The largest request body passed on to a panel. */
export const RELAY_MAX_REQUEST_BYTES = 64 * 1024;
/** At most this many providers in one poll. */
export const RELAY_MAX_PAIRINGS = 50;
/** A result names its pairing in these headers (not the body), so the server checks it before reading a large reply. */
export const RELAY_PAIRING_HEADERS = Object.freeze({ provider: 'x-kr-relay-provider', secret: 'x-kr-relay-secret' });
/** The only request headers passed on to a panel; the extension adds the sign-in itself. */
export const RELAY_HEADERS = Object.freeze(['accept', 'accept-language', 'content-type', 'idempotency-key']);
/** Every panel call the relay makes: a method and an exact path, where `:id` is a number. Any query string is allowed. */
export const RELAY_ROUTES = Object.freeze([
  { method: 'GET', path: '/api/v1/auth/me' },
  { method: 'GET', path: '/api/v1/user/profile' },
  { method: 'GET', path: '/api/v1/groups/available' },
  { method: 'GET', path: '/api/v1/groups/rates' },
  { method: 'GET', path: '/api/v1/model-plaza' },
  { method: 'GET', path: '/api/v1/channels/available' },
  { method: 'GET', path: '/api/v1/usage' },
  { method: 'GET', path: '/api/v1/usage/errors' },
  { method: 'GET', path: '/api/v1/keys' },
  { method: 'GET', path: '/api/v1/keys/:id' },
  { method: 'POST', path: '/api/v1/keys' },
  { method: 'DELETE', path: '/api/v1/keys/:id' },
].map(route => Object.freeze(route)));

/** Whether a panel call is one the relay makes (`path` from the panel root, with or without its query). Same as the contract's relayRouteAllowed. */
export function relayRouteAllowed(method, path) {
  if (typeof method !== 'string' || typeof path !== 'string' || path.length > 2048) return false;
  const mark = path.indexOf('?');
  const bare = mark < 0 ? path : path.slice(0, mark);
  if (!bare.startsWith('/api/v1/') || /[\\#%]|\/\.|\/\//.test(bare)) return false;
  return RELAY_ROUTES.some(route => route.method === method.toUpperCase()
    && new RegExp(`^${route.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(':id', '[0-9]{1,20}')}$`).test(bare));
}

// BrowserRelay: this extension's own settings.

/** The key of the pairings in the extension's lasting storage (relay.js), an object keyed by provider ID. Nothing else is kept there. */
export const RELAYS_KEY = 'relays';
/** The alarm that wakes the worker to check in while a pairing exists. */
export const RELAY_ALARM = 'kr-relay';
export const RELAY_ALARM_MINUTES = 0.5;
/** A poll is given up a little after the server's wait, and below the 30 s after which Chrome may stop the worker. */
export const RELAY_POLL_TIMEOUT_MS = RELAY_POLL_WAIT_MS + 5_000;
/** Panel calls running at once, across every pairing. */
export const RELAY_MAX_RUNNING = 4;
/** Failed polls in a row to one console before the loop stops checking in there (the alarm starts it again). */
export const RELAY_MAX_POLL_FAILURES = 3;
/** Renew the sign-in first when it expires sooner than this. */
export const RELAY_REFRESH_BEFORE_MS = 60_000;
/** A job's time limit is kept within these bounds. */
export const RELAY_MIN_JOB_TIMEOUT_MS = 1_000;
export const RELAY_MAX_JOB_TIMEOUT_MS = 60_000;
/** The time limit for the sign-in check and for renewing a sign-in. */
export const PANEL_CHECK_TIMEOUT_MS = 15_000;
/** The largest reply read from the sign-in check or a renewal. */
export const PANEL_SMALL_REPLY_BYTES = 256 * 1024;
/** The time limit for posting one job's result. */
export const RELAY_RESULT_TIMEOUT_MS = 25_000;
/** The wait after a failed poll, and the shortest time between two polls. */
export const RELAY_RETRY_DELAY_MS = 3_000;
export const RELAY_MIN_POLL_INTERVAL_MS = 1_000;
/** While calls wait for a free slot, storage is read this often so Chrome keeps the worker running. */
export const RELAY_KEEPALIVE_MS = 20_000;

/** Where a Sub2API panel's Vue front end keeps its sign-in (localStorage, on the panel's origin). */
export const SESSION_KEYS = Object.freeze({
  accessToken: 'auth_token',
  refreshToken: 'refresh_token',
  expiresAt: 'token_expires_at',
  user: 'auth_user',
});

/** The chrome.storage.session key of the one pending connect. */
export const PENDING_KEY = 'pendingConnect';
/** A longer token is not read at all; a longer optional value (the expiry, the user hint) counts as missing. */
export const MAX_STORED_VALUE_LENGTH = 8192;
/** How long "Connected as …" stays on screen before the panel tab closes. */
export const CLOSE_TAB_DELAY_MS = 1500;
/**
 * How long to wait for kineticRouter to answer a capture (it asks the panel
 * twice, within 20 s). Below 30 s: Chrome stops an extension's service worker
 * when a fetch takes longer than that, and the popup would then hear nothing.
 */
export const CAPTURE_TIMEOUT_MS = 25_000;

const TICKET_ID = /^[A-Za-z0-9_-]{8,128}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const JOB_ID = /^[A-Za-z0-9_-]{8,64}$/;
// The server's own provider IDs; the reserved names are refused because pairings are kept in an object keyed by them.
const PROVIDER_ID = /^[A-Za-z0-9._-]{1,100}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REFRESH_TOKEN = /^rt_[0-9a-f]{64}$/;
const ACCESS_TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_ACCESS_TOKEN_LENGTH = 4096;
const MAX_EXPIRES_AT = 1e14;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

export const TEXT = Object.freeze({
  badSender: 'Only the kineticRouter console can start a connect.',
  badTicket: 'This connect ticket is not valid. Press Connect again in kineticRouter.',
  wrongCaptureOrigin: 'This connect ticket points somewhere other than the page that sent it.',
  panelNotHttps: 'The panel address must start with https://.',
  panelIsDashboard: 'The panel address cannot be kineticRouter itself.',
  expired: 'This connect has expired. Press Connect again in kineticRouter.',
  nothingPending: 'Nothing to send. Press Connect on the provider’s page in kineticRouter first.',
  wrongTab: 'This tab is not the panel you started Connect for.',
  signInFirst: 'Sign in on this page first.',
  notSub2Api: 'The sign-in on this page is not in the form a Sub2API panel uses.',
  tooLarge: 'The sign-in on this page is too large to send.',
  cannotRead: 'Could not read this tab. Click the kineticRouter Connect button again while the panel tab is open.',
  busy: 'Already sending. Wait a moment.',
  unreachable: 'Could not reach kineticRouter. Check that the console is running, then try again.',
  noAnswer: 'kineticRouter did not answer in time. Check the provider’s page in kineticRouter before trying again.',
  noReply: 'The extension did not answer. Check the provider’s page in kineticRouter before trying again: the sign-in may have arrived.',
  openFailed: 'Could not open the panel’s sign-in page.',
  unknown: 'Unknown request.',
  // Keeping the sign-in in Chrome (BrowserRelay): the pairing check.
  bindingMismatch: 'The panel refused this sign-in when the extension used it, so this panel cannot be read through Chrome. Sign in on the panel again; then ask the provider to turn session binding off.',
  panelRefused: 'The panel did not accept this sign-in. Sign in on the panel again, then press Send.',
  panelEnded: 'The panel ended this sign-in. Sign in on the panel again, then press Send.',
  panelNoAccount: 'The panel did not say which account this sign-in is for.',
  panelUnreachable: 'The extension could not reach the panel. Check that the panel opens in this tab, then press Send again.',
  panelSlow: 'The panel did not answer the extension in time. Press Send again.',
  panelRedirected: 'The panel sent the extension to another address instead of answering. Check the panel address in kineticRouter.',
  panelOdd: 'The panel answered the extension in a form it does not know.',
  badRelayReply: 'kineticRouter answered in a form this extension does not know, so nothing was kept. Reload the extension in chrome://extensions, then press Connect again in kineticRouter.',
  notKept: 'Chrome could not keep this sign-in in the extension’s storage. Press Connect again in kineticRouter.',
  // Why a relayed call was not made (sent to the server as the job's message).
  relayRoute: 'The extension does not make this kind of call to a panel.',
  relayBadJob: 'The request was not in the form the extension expects.',
  relayBody: 'The request body is too large, or a GET carries one.',
  relayEnded: 'The sign-in kept in Chrome has ended. Sign in again from kineticRouter.',
  relayStopped: 'The sign-in kept in Chrome was stopped from the extension.',
  relayNoPermission: 'Chrome no longer lets the extension reach this panel.',
  relayWaited: 'It waited too long in Chrome behind other requests, so it was not sent.',
  relayUnreachable: 'Chrome could not reach the panel.',
  relayTimeout: 'The panel did not answer in time.',
  relayTooLarge: 'The panel’s reply was too large to pass on.',
  relayRedirected: 'The panel answered with a redirect, which the extension does not follow.',
  relayRenewFailed: 'Chrome could not renew the sign-in with the panel.',
});

/** Why Send stopped: Chrome has not allowed the extension to reach the panel. */
export function permissionNote(host) {
  return `Chrome must allow kineticRouter Connect to reach ${host}, so it can read the panel for you from this browser. Press Send again and choose Allow.`;
}

/** The host permission a pairing needs: exactly its panel origin. */
export function panelPattern(origin) {
  return `${origin}/*`;
}

// Control, zero-width and bidirectional characters, as code point ranges.
const INVISIBLE_RANGES = [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2066, 0x2069], [0xfeff, 0xfeff]];
const isInvisible = code => INVISIBLE_RANGES.some(([low, high]) => code >= low && code <= high);

/** A short, single-line string for showing with textContent, or '' when the value is not a string. */
export function cleanText(value, max = 200) {
  if (typeof value !== 'string') return '';
  let visible = '';
  for (const character of value) visible += isInvisible(character.codePointAt(0)) ? ' ' : character;
  return visible.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** The origin of an http(s) URL with no user name or password in it, or null. */
export function originOf(url) {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.origin;
}

export function isDashboardOrigin(origin) {
  return typeof origin === 'string' && DASHBOARD_ORIGINS.includes(origin);
}

export function isTicketId(value) {
  return typeof value === 'string' && TICKET_ID.test(value);
}

/**
 * Which connect a `kr-connect/cancel` is for: `{ ticketId }` when it names
 * one (a dialog cancels only its own, never a newer one started from another
 * console tab), `{ ticketId: undefined }` for a bare cancel (whatever is
 * waiting), or null when the ticket ID it names is malformed.
 */
export function cancelTarget(message) {
  const named = message && typeof message === 'object' && 'ticketId' in message ? message.ticketId : undefined;
  if (named === undefined) return { ticketId: undefined };
  return isTicketId(named) ? { ticketId: named } : null;
}

/** The origin of the page that sent a runtime message (MessageSender.origin, else its URL). */
export function senderOrigin(sender) {
  if (!sender || typeof sender !== 'object') return null;
  if (typeof sender.origin === 'string' && sender.origin !== 'null') return sender.origin;
  return originOf(sender.url);
}

/**
 * Why a panel origin is refused, or null when it is accepted. It must be an
 * exact https origin; a panel on http://localhost or http://127.0.0.1 is
 * accepted only for a connect started from the development console.
 */
export function panelOriginProblem(origin, { allowLocalhost = false } = {}) {
  if (typeof origin !== 'string' || origin.length > 300) return TEXT.badTicket;
  let parsed;
  try { parsed = new URL(origin); } catch { return TEXT.badTicket; }
  if (parsed.origin !== origin || parsed.username || parsed.password) return TEXT.badTicket;
  if (parsed.protocol === 'https:') return isDashboardOrigin(origin) ? TEXT.panelIsDashboard : null;
  if (parsed.protocol === 'http:' && allowLocalhost && LOCAL_HOSTS.has(parsed.hostname)) {
    return isDashboardOrigin(origin) ? TEXT.panelIsDashboard : null;
  }
  return TEXT.panelNotHttps;
}

/**
 * Checks a `kr-connect/start` message and its sender. Returns the pending
 * connect to keep in chrome.storage.session, or a plain-words error.
 */
export function validateStart(message, sender, now) {
  const from = senderOrigin(sender);
  if (!isDashboardOrigin(from)) return { ok: false, error: TEXT.badSender };
  // Only the console page itself, never a frame inside it.
  if (Number.isInteger(sender.frameId) && sender.frameId !== 0) return { ok: false, error: TEXT.badSender };
  const ticket = message && typeof message === 'object' ? message.ticket : null;
  if (!ticket || typeof ticket !== 'object') return { ok: false, error: TEXT.badTicket };
  const { ticketId, secret, captureUrl, panelLoginUrl, panelOrigin, providerName, expiresAt, keptIn } = ticket;
  if (typeof ticketId !== 'string' || !TICKET_ID.test(ticketId)) return { ok: false, error: TEXT.badTicket };
  // 'chrome': the sign-in stays in this Chrome (BrowserRelay). Left out: it is handed to the server.
  if (keptIn !== undefined && keptIn !== 'chrome') return { ok: false, error: TEXT.badTicket };
  if (typeof secret !== 'string' || !SECRET.test(secret)) return { ok: false, error: TEXT.badTicket };

  if (typeof captureUrl !== 'string') return { ok: false, error: TEXT.badTicket };
  let capture;
  try { capture = new URL(captureUrl); } catch { return { ok: false, error: TEXT.badTicket }; }
  if (capture.origin !== from) return { ok: false, error: TEXT.wrongCaptureOrigin };
  if (capture.username || capture.password || capture.search || capture.hash) return { ok: false, error: TEXT.badTicket };
  if (capture.pathname !== `${CAPTURE_PREFIX}${ticketId}`) return { ok: false, error: TEXT.badTicket };

  const panelProblem = panelOriginProblem(panelOrigin, { allowLocalhost: from === DEVELOPMENT_DASHBOARD_ORIGIN });
  if (panelProblem) return { ok: false, error: panelProblem };
  if (originOf(panelLoginUrl) !== panelOrigin) return { ok: false, error: TEXT.badTicket };

  const name = cleanText(providerName, 120);
  if (!name) return { ok: false, error: TEXT.badTicket };
  // The server's own clock wrote expiresAt; this computer's may be minutes off either way. The ticket was minted just
  // now, so its 10 minutes are counted from here, and the server stays the judge of when it really ends.
  if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) return { ok: false, error: TEXT.badTicket };

  const tab = sender && typeof sender.tab === 'object' && sender.tab ? sender.tab : null;
  return {
    ok: true,
    pending: {
      ticketId,
      secret,
      captureUrl: capture.href,
      panelLoginUrl,
      panelOrigin,
      providerName: name,
      // A ticket's lifetime on this computer's clock, from when it arrived.
      expiresAt: now + TICKET_TTL_MS,
      dashboardOrigin: from,
      dashboardTabId: tab && Number.isInteger(tab.id) ? tab.id : null,
      dashboardWindowId: tab && Number.isInteger(tab.windowId) ? tab.windowId : null,
      ...(keptIn === 'chrome' ? { keptIn } : {}),
    },
  };
}

/** A pending connect read back from storage, or null when it is missing, malformed or expired. */
export function livePending(value, now) {
  if (!value || typeof value !== 'object') return null;
  const fields = ['ticketId', 'secret', 'captureUrl', 'panelLoginUrl', 'panelOrigin', 'providerName', 'dashboardOrigin'];
  if (fields.some(field => typeof value[field] !== 'string')) return null;
  if (typeof value.expiresAt !== 'number' || value.expiresAt <= now) return null;
  if (value.keptIn !== undefined && value.keptIn !== 'chrome') return null;
  return value;
}

/** The popup's view of a pending connect and the tab it was opened on. */
export function describeState(pending, tabUrl, now) {
  if (!pending) return { kind: 'idle' };
  return {
    kind: originOf(tabUrl) === pending.panelOrigin ? 'ready' : 'elsewhere',
    providerName: pending.providerName,
    panelHost: hostOf(pending.panelOrigin),
    // The popup asks Chrome for exactly this origin before a Chrome-kept send.
    panelOrigin: pending.panelOrigin,
    dashboardHost: hostOf(pending.dashboardOrigin),
    minutesLeft: Math.max(1, Math.ceil((pending.expiresAt - now) / 60_000)),
    keptIn: pending.keptIn === 'chrome' ? 'chrome' : null,
  };
}

export function hostOf(origin) {
  try { return new URL(origin).host; } catch { return ''; }
}

/**
 * Runs inside the panel tab (chrome.scripting.executeScript, ISOLATED world),
 * so it must not use anything from this module: only its arguments and the
 * page's location and localStorage. It returns the raw tokens and expiry;
 * the service worker checks them with parsePanelRead.
 *
 * The panel keeps its whole user record in `auth_user` (an uploaded avatar
 * is a data URL of up to about 27,000 characters), so only the ID, email and
 * user name leave the page, as a small JSON hint. Only the two tokens must be
 * whole: an oversized token refuses the read (`tooLong`); an oversized
 * optional value counts as missing.
 */
export function readPanelSession(keys, maxLength) {
  const result = { origin: location.origin, tooLong: false, values: {} };
  for (const name of Object.keys(keys)) {
    let value = null;
    try { value = window.localStorage.getItem(keys[name]); } catch { value = null; }
    if (typeof value !== 'string') value = null;
    if (name === 'user' && value !== null) {
      let user = null;
      // A user record past 1 MB is not parsed at all.
      if (value.length <= 1_048_576) { try { user = JSON.parse(value); } catch { user = null; } }
      const short = (field, max) => (typeof field === 'string' ? field.slice(0, max) : undefined);
      value = user && typeof user === 'object' && !Array.isArray(user)
        ? JSON.stringify({
          id: Number.isSafeInteger(user.id) ? user.id : short(user.id, 64),
          email: short(user.email, 254),
          username: short(user.username, 120),
        })
        : null;
    }
    if (value !== null && value.length > maxLength) {
      if (name === 'accessToken' || name === 'refreshToken') result.tooLong = true;
      value = null;
    }
    result.values[name] = value;
  }
  return result;
}

/**
 * Runs inside the panel tab after a successful capture. It removes the
 * sign-in from this browser so the tab cannot refresh it again. It never
 * presses the panel's Log out and never calls /auth/logout.
 */
export function clearPanelSession(keyNames, expectedOrigin) {
  if (location.origin !== expectedOrigin) return false;
  for (const key of keyNames) {
    try { window.localStorage.removeItem(key); } catch { /* nothing to remove */ }
  }
  return true;
}

/** Checks what readPanelSession returned. The tokens stay in memory only. */
export function parsePanelRead(read, panelOrigin) {
  if (!read || typeof read !== 'object' || !read.values || typeof read.values !== 'object') return { ok: false, error: TEXT.cannotRead };
  if (read.origin !== panelOrigin) return { ok: false, error: TEXT.wrongTab };
  if (read.tooLong) return { ok: false, error: TEXT.notSub2Api };
  const refreshToken = typeof read.values.refreshToken === 'string' ? read.values.refreshToken.trim() : '';
  const accessToken = typeof read.values.accessToken === 'string' ? read.values.accessToken.trim() : '';
  if (!refreshToken || !accessToken) return { ok: false, error: TEXT.signInFirst };
  if (!REFRESH_TOKEN.test(refreshToken)) return { ok: false, error: TEXT.notSub2Api };
  if (accessToken.length > MAX_ACCESS_TOKEN_LENGTH || !ACCESS_TOKEN.test(accessToken)) return { ok: false, error: TEXT.notSub2Api };

  const session = { accessToken, refreshToken };
  const expiresAt = typeof read.values.expiresAt === 'string' ? Number(read.values.expiresAt.trim()) : Number.NaN;
  if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= MAX_EXPIRES_AT) session.expiresAt = expiresAt;
  const user = userHint(read.values.user);
  if (user) session.user = user;
  return { ok: true, session };
}

/**
 * A small hint of who is signed in, from the panel's auth_user. The server
 * never trusts it: it asks the panel itself (GET /api/v1/auth/me).
 */
function userHint(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const hint = {};
  if (Number.isSafeInteger(parsed.id)) hint.id = parsed.id;
  else if (typeof parsed.id === 'string' && parsed.id.length <= 64) hint.id = parsed.id;
  const email = cleanText(parsed.email, 254);
  if (email) hint.email = email;
  const username = cleanText(parsed.username, 120);
  if (username) hint.username = username;
  return Object.keys(hint).length ? hint : null;
}

/** The JSON body for POST captureUrl, within the server's size limit. */
export function buildCaptureBody(pending, session) {
  const body = {
    secret: pending.secret,
    panelOrigin: pending.panelOrigin,
    session: {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      ...(session.expiresAt !== undefined ? { expiresAt: session.expiresAt } : {}),
      ...(session.user !== undefined ? { user: session.user } : {}),
    },
  };
  let text = JSON.stringify(body);
  if (byteLength(text) > MAX_BODY_BYTES && body.session.user !== undefined) {
    delete body.session.user;
    text = JSON.stringify(body);
  }
  if (byteLength(text) > MAX_BODY_BYTES) return { ok: false, error: TEXT.tooLarge };
  return { ok: true, text };
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

/** Turns the capture route's reply into "connected as …" or a plain-words error. */
export function readCaptureReply(status, payload) {
  if (status >= 200 && status < 300 && payload && payload.ok === true && payload.data && payload.data.state === 'connected') {
    return { ok: true, account: cleanText(String(payload.data.account ?? ''), 254) || 'your account' };
  }
  const message = payload && payload.ok === false && payload.error ? cleanText(payload.error.message, 300) : '';
  if (message) return { ok: false, error: message };
  if (status === 404 || status === 410) return { ok: false, error: 'This connect is no longer open. Press Connect again in kineticRouter.' };
  if (status === 413) return { ok: false, error: TEXT.tooLarge };
  if (status === 429) return { ok: false, error: 'Too many tries. Wait a minute, then try again.' };
  return { ok: false, error: `kineticRouter could not connect this sign-in (HTTP ${status}).` };
}

/**
 * Failures after which the server will never take this ticket again: it was
 * used (a capture claimed it, whether or not taking the sign-in over then
 * worked) or it expired. Other failures (a wrong secret or panel, a bad body,
 * too many tries, no answer) leave the ticket open, so Send can be pressed again.
 */
const USED_UP_CODES = new Set([
  'CONNECT_TICKET_NOT_FOUND',
  'CONNECT_TICKET_USED',
  'CONNECT_TICKET_EXPIRED',
  'CONNECT_REFUSED',
  'CONNECT_PANEL_FAILED',
  'CONNECT_ADDRESS_CHANGED',
  'CONNECT_SUB2API_ONLY',
  'CONNECT_NOT_SAVED',
  'CONNECT_FAILED',
]);

/** After these answers the ticket cannot be used again, so the pending connect is dropped. */
export function ticketIsGone(status, payload) {
  if (status === 404 || status === 410) return true;
  const code = payload && payload.ok === false && payload.error && typeof payload.error === 'object' ? payload.error.code : undefined;
  return typeof code === 'string' && USED_UP_CODES.has(code);
}

// ---------------------------------------------------------------------------
// BrowserRelay: the sign-in stays in this Chrome, and the service worker
// makes the panel calls the server queues (relay.js). The pure parts follow.

export function isProviderId(value) {
  return typeof value === 'string' && PROVIDER_ID.test(value) && !RESERVED_KEYS.has(value);
}

export function isJobId(value) {
  return typeof value === 'string' && JOB_ID.test(value);
}

export function isAccessToken(value) {
  return typeof value === 'string' && value.length <= MAX_ACCESS_TOKEN_LENGTH && ACCESS_TOKEN.test(value);
}

export function isRefreshToken(value) {
  return typeof value === 'string' && REFRESH_TOKEN.test(value);
}

export function utf8Length(text) {
  return byteLength(text);
}

/** The capture body for a sign-in kept in Chrome: only the account the extension's own check found, never a token. */
export function buildRelayCaptureBody(pending, account) {
  return JSON.stringify({ secret: pending.secret, panelOrigin: pending.panelOrigin, relay: { account } });
}

/**
 * The pairing in a capture reply, or null unless it is exactly what this
 * extension expects: its check-in addresses on the console that started the
 * connect, a provider ID and a 43-character secret.
 */
export function readRelayPairing(relay, dashboardOrigin) {
  if (!isDashboardOrigin(dashboardOrigin) || !relay || typeof relay !== 'object') return null;
  const { providerId, secret, pollUrl, resultUrl } = relay;
  if (!isProviderId(providerId)) return null;
  if (typeof secret !== 'string' || !SECRET.test(secret)) return null;
  if (pollUrl !== `${dashboardOrigin}${RELAY_PREFIX}poll` || resultUrl !== `${dashboardOrigin}${RELAY_PREFIX}result`) return null;
  return { providerId, secret, pollUrl, resultUrl };
}

/** The panel's reason for refusing a request: its JSON body's `reason`, else a string `code`. */
export function panelReason(text) {
  if (typeof text !== 'string' || !text || text.length > 65_536) return undefined;
  let payload;
  try { payload = JSON.parse(text); } catch { return undefined; }
  if (!payload || typeof payload !== 'object') return undefined;
  if (typeof payload.reason === 'string' && payload.reason) return payload.reason;
  return typeof payload.code === 'string' && payload.code ? payload.code : undefined;
}

/** Who a Sub2API user record is: the email, else the user name, else `User #<id>`. */
export function accountOf(user) {
  if (!user || typeof user !== 'object') return '';
  const email = cleanText(user.email, 300);
  if (email.includes('@') && email.length <= 254) return email;
  const username = cleanText(user.username, 300);
  if (username && username.length <= 128) return username;
  if (Number.isSafeInteger(user.id) || (typeof user.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(user.id))) return `User #${user.id}`;
  return '';
}

/**
 * The panel's answer to GET /api/v1/auth/me, made by the worker with the tab's
 * sign-in: the account, `expired` (renew, then check again), or a plain error.
 */
export function readMeReply(status, text) {
  if (status === 401) {
    const reason = panelReason(text);
    if (reason === 'TOKEN_EXPIRED') return { ok: false, expired: true };
    if (reason === 'SESSION_BINDING_MISMATCH') return { ok: false, error: TEXT.bindingMismatch };
    return { ok: false, error: TEXT.panelRefused };
  }
  if (status === 403) return { ok: false, error: TEXT.panelRefused };
  if (status < 200 || status >= 300) return { ok: false, error: `The panel answered HTTP ${status} when the extension checked this sign-in. Try again in a minute.` };
  let payload;
  try { payload = JSON.parse(text); } catch { return { ok: false, error: TEXT.panelOdd }; }
  if (!payload || typeof payload !== 'object' || payload.code !== 0 || !payload.data || typeof payload.data !== 'object') return { ok: false, error: TEXT.panelOdd };
  const account = accountOf(payload.data);
  return account ? { ok: true, account } : { ok: false, error: TEXT.panelNoAccount };
}

/** The panel's answer to POST /api/v1/auth/refresh: the new pair, or why not. */
export function readRefreshReply(status, text, now) {
  if (status < 200 || status >= 300) return { ok: false, error: `${TEXT.relayRenewFailed} (HTTP ${status})` };
  let payload;
  try { payload = JSON.parse(text); } catch { return { ok: false, error: TEXT.relayRenewFailed }; }
  const data = payload && typeof payload === 'object' && payload.code === 0 ? payload.data : null;
  if (!data || typeof data !== 'object' || !isAccessToken(data.access_token) || !isRefreshToken(data.refresh_token)) return { ok: false, error: TEXT.relayRenewFailed };
  const seconds = Number(data.expires_in);
  const expiresAt = Number.isFinite(seconds) && seconds > 0 && seconds < 1e9 ? now + Math.round(seconds * 1000) : null;
  return { ok: true, tokens: { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt } };
}

/** One stored pairing, or null when it is malformed (it is then dropped). */
export function readPairing(value, providerId) {
  if (!value || typeof value !== 'object' || value.providerId !== providerId || !isProviderId(providerId)) return null;
  const strings = ['providerName', 'panelOrigin', 'dashboardOrigin', 'pollUrl', 'resultUrl', 'secret', 'account'];
  if (strings.some(field => typeof value[field] !== 'string')) return null;
  if (!readRelayPairing(value, value.dashboardOrigin) || originOf(value.panelOrigin) !== value.panelOrigin) return null;
  if (typeof value.pairedAt !== 'number') return null;
  const ended = value.ended && typeof value.ended === 'object' && typeof value.ended.at === 'number'
    ? { at: value.ended.at, reason: cleanText(value.ended.reason, 300) }
    : null;
  if (!ended && (!isAccessToken(value.accessToken) || !isRefreshToken(value.refreshToken))) return null;
  return {
    providerId,
    providerName: value.providerName,
    panelOrigin: value.panelOrigin,
    dashboardOrigin: value.dashboardOrigin,
    pollUrl: value.pollUrl,
    resultUrl: value.resultUrl,
    secret: value.secret,
    account: value.account,
    accessToken: ended ? null : value.accessToken,
    refreshToken: ended ? null : value.refreshToken,
    expiresAt: !ended && typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) ? value.expiresAt : null,
    pairedAt: value.pairedAt,
    ended,
  };
}

/** The stored pairings, checked, in an object with no prototype (provider IDs are its keys). */
export function readPairings(value) {
  const pairings = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return pairings;
  for (const [providerId, stored] of Object.entries(value)) {
    const pairing = readPairing(stored, providerId);
    if (pairing) pairings[providerId] = pairing;
  }
  return pairings;
}

/** What the popup is shown of a pairing: never a token or the secret. */
export function describePairing(pairing) {
  return {
    providerId: pairing.providerId,
    providerName: pairing.providerName,
    panelHost: hostOf(pairing.panelOrigin),
    account: pairing.account,
    pairedAt: pairing.pairedAt,
    ended: pairing.ended ? { at: pairing.ended.at, reason: pairing.ended.reason } : null,
  };
}

/** Only the allowed request headers, lower case, with single-line values. */
export function relayHeaders(headers) {
  const kept = {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return kept;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (RELAY_HEADERS.includes(lower) && typeof value === 'string' && value.length <= 1024 && !/[\r\n\0]/.test(value)) kept[lower] = value;
  }
  return kept;
}

/**
 * Checks one job before anything is sent: an allowed route, a body within the
 * limit (none on a GET), and a time limit within 1 to 60 s. Returns the call
 * to make, or why it is refused.
 */
export function checkRelayJob(job) {
  if (!job || typeof job !== 'object') return { ok: false, message: TEXT.relayBadJob };
  const method = typeof job.method === 'string' ? job.method.toUpperCase() : '';
  const { path } = job;
  if (typeof path !== 'string' || !path.startsWith('/') || !relayRouteAllowed(method, path)) return { ok: false, message: TEXT.relayRoute };
  const body = job.body === undefined || job.body === null ? null : job.body;
  if (body !== null && (typeof body !== 'string' || method === 'GET' || byteLength(body) > RELAY_MAX_REQUEST_BYTES)) return { ok: false, message: TEXT.relayBody };
  const asked = Number(job.timeoutMs);
  const timeoutMs = Math.min(RELAY_MAX_JOB_TIMEOUT_MS, Math.max(RELAY_MIN_JOB_TIMEOUT_MS, Number.isFinite(asked) ? Math.round(asked) : 15_000));
  return { ok: true, method, path, headers: relayHeaders(job.headers), body, timeoutMs };
}

/** The server's answer to a poll: the jobs and the providers to forget, `busy` (429), or `failed`. */
export function readPollReply(status, payload) {
  if (status === 429) return { kind: 'busy' };
  if (status < 200 || status >= 300 || !payload || payload.ok !== true || !payload.data || typeof payload.data !== 'object') return { kind: 'failed' };
  const { jobs, forget } = payload.data;
  if (!Array.isArray(jobs) || !Array.isArray(forget)) return { kind: 'failed' };
  return {
    kind: 'ok',
    jobs: jobs.filter(job => job && typeof job === 'object' && !Array.isArray(job)),
    forget: forget.filter(isProviderId),
  };
}
