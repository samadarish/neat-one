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
});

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
});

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
  const { ticketId, secret, captureUrl, panelLoginUrl, panelOrigin, providerName, expiresAt } = ticket;
  if (typeof ticketId !== 'string' || !TICKET_ID.test(ticketId)) return { ok: false, error: TEXT.badTicket };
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
    },
  };
}

/** A pending connect read back from storage, or null when it is missing, malformed or expired. */
export function livePending(value, now) {
  if (!value || typeof value !== 'object') return null;
  const fields = ['ticketId', 'secret', 'captureUrl', 'panelLoginUrl', 'panelOrigin', 'providerName', 'dashboardOrigin'];
  if (fields.some(field => typeof value[field] !== 'string')) return null;
  if (typeof value.expiresAt !== 'number' || value.expiresAt <= now) return null;
  return value;
}

/** The popup's view of a pending connect and the tab it was opened on. */
export function describeState(pending, tabUrl, now) {
  if (!pending) return { kind: 'idle' };
  return {
    kind: originOf(tabUrl) === pending.panelOrigin ? 'ready' : 'elsewhere',
    providerName: pending.providerName,
    panelHost: hostOf(pending.panelOrigin),
    dashboardHost: hostOf(pending.dashboardOrigin),
    minutesLeft: Math.max(1, Math.ceil((pending.expiresAt - now) / 60_000)),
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
