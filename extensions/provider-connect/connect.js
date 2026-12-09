// kineticRouter Connect: what the service worker does, with the chrome API,
// fetch, the clock and the timer passed in so tests can replace them.
//
// Rules kept here:
// - At most one pending connect, only in chrome.storage.session (memory,
//   trusted extension pages only). It holds the ticket and its secret, never a
//   token, and is cleared on success, cancel and expiry.
// - Tokens are read from the panel tab only when the owner clicks Send, held
//   in memory for the one request to the ticket's capture URL, and never
//   stored or logged. Nothing here writes to the console.

import {
  CAPTURE_TIMEOUT_MS,
  CLOSE_TAB_DELAY_MS,
  MAX_STORED_VALUE_LENGTH,
  MESSAGE,
  PENDING_KEY,
  POPUP_MESSAGE,
  SESSION_KEYS,
  TEXT,
  buildCaptureBody,
  cancelTarget,
  clearPanelSession,
  describeState,
  isDashboardOrigin,
  livePending,
  originOf,
  parsePanelRead,
  readCaptureReply,
  readPanelSession,
  senderOrigin,
  ticketIsGone,
  validateStart,
} from './lib.js';

const BADGE_COLOR = '#2563eb';
const IDLE_TITLE = 'kineticRouter Connect';

export function createConnect({ chrome, fetch, now = () => Date.now(), schedule = (fn, ms) => setTimeout(fn, ms) }) {
  let sending = false;

  async function readStored() {
    const stored = await chrome.storage.session.get(PENDING_KEY);
    return stored ? stored[PENDING_KEY] : undefined;
  }

  /** The live pending connect; an expired or malformed one is cleared on the way. */
  async function loadPending() {
    const stored = await readStored();
    const pending = livePending(stored, now());
    if (!pending && stored !== undefined) await clearPending();
    return pending;
  }

  async function clearPending(ticketId) {
    if (ticketId !== undefined) {
      const stored = await readStored();
      // A newer connect may have replaced this one while it was being sent.
      if (!stored || stored.ticketId !== ticketId) return;
    }
    await chrome.storage.session.remove(PENDING_KEY);
    await showBadge(null);
  }

  async function showBadge(pending) {
    try {
      await chrome.action.setBadgeText({ text: pending ? '1' : '' });
      if (pending) await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
      await chrome.action.setTitle({ title: pending ? `${IDLE_TITLE}: waiting for your sign-in to ${pending.providerName}` : IDLE_TITLE });
    } catch {
      // The badge is only a hint.
    }
  }

  /** Clears the badge once the pending connect expires, while the worker is awake. */
  function expireLater(pending) {
    const wait = Math.max(0, pending.expiresAt - now()) + 1000;
    schedule(() => { void refreshBadge(); }, wait);
  }

  async function refreshBadge() {
    const pending = await loadPending();
    await showBadge(pending);
    return pending;
  }

  async function start(message, sender) {
    const checked = validateStart(message, sender, now());
    if (!checked.ok) return { ok: false, error: checked.error };
    const pending = checked.pending;
    await chrome.storage.session.set({ [PENDING_KEY]: pending });
    try {
      const options = { url: pending.panelLoginUrl, active: true };
      if (pending.dashboardTabId !== null && pending.dashboardWindowId !== null) {
        options.windowId = pending.dashboardWindowId;
        options.openerTabId = pending.dashboardTabId;
      }
      try {
        await chrome.tabs.create(options);
      } catch {
        await chrome.tabs.create({ url: pending.panelLoginUrl, active: true });
      }
    } catch {
      await clearPending(pending.ticketId);
      return { ok: false, error: TEXT.openFailed };
    }
    await showBadge(pending);
    expireLater(pending);
    return { ok: true };
  }

  /** chrome.runtime.onMessageExternal: messages from the dashboard page. */
  async function handleExternal(message, sender) {
    if (!isDashboardOrigin(senderOrigin(sender))) return { ok: false, error: TEXT.badSender };
    const type = message && typeof message === 'object' ? message.type : undefined;
    if (type === MESSAGE.ping) return { ok: true, version: chrome.runtime.getManifest().version };
    if (type === MESSAGE.start) return start(message, sender);
    if (type === MESSAGE.cancel) {
      // A dialog cancels only the connect it started: a newer one from another console tab stays.
      const target = cancelTarget(message);
      if (!target) return { ok: false, error: TEXT.badTicket };
      await clearPending(target.ticketId);
      return { ok: true };
    }
    return { ok: false, error: TEXT.unknown };
  }

  /** Only this extension's own popup may use the internal messages. */
  function fromPopup(sender) {
    return Boolean(sender)
      && sender.id === chrome.runtime.id
      && !sender.tab
      && typeof sender.url === 'string'
      && sender.url.startsWith(chrome.runtime.getURL('popup.html'));
  }

  async function tabUrl(tabId) {
    if (!Number.isInteger(tabId)) return null;
    try {
      const tab = await chrome.tabs.get(tabId);
      return tab && typeof tab.url === 'string' ? tab.url : null;
    } catch {
      return null;
    }
  }

  async function state(tabId) {
    const stored = await readStored();
    const pending = await refreshBadge();
    if (!pending && stored !== undefined) return { kind: 'expired' };
    return describeState(pending, await tabUrl(tabId), now());
  }

  async function openLogin() {
    const pending = await loadPending();
    if (!pending) return { ok: false, error: TEXT.expired };
    try {
      await chrome.tabs.create({ url: pending.panelLoginUrl, active: true });
      return { ok: true };
    } catch {
      return { ok: false, error: TEXT.openFailed };
    }
  }

  async function send(tabId) {
    if (sending) return { ok: false, error: TEXT.busy };
    sending = true;
    try {
      return await sendOnce(tabId);
    } finally {
      sending = false;
    }
  }

  async function sendOnce(tabId) {
    const stored = await readStored();
    const pending = await loadPending();
    if (!pending) return { ok: false, error: stored === undefined ? TEXT.nothingPending : TEXT.expired };
    if (!Number.isInteger(tabId) || originOf(await tabUrl(tabId)) !== pending.panelOrigin) return { ok: false, error: TEXT.wrongTab };

    let read;
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'ISOLATED',
        func: readPanelSession,
        args: [SESSION_KEYS, MAX_STORED_VALUE_LENGTH],
      });
      read = frame ? frame.result : undefined;
    } catch {
      return { ok: false, error: TEXT.cannotRead };
    }
    const parsed = parsePanelRead(read, pending.panelOrigin);
    if (!parsed.ok) return parsed;
    const body = buildCaptureBody(pending, parsed.session);
    if (!body.ok) return body;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, CAPTURE_TIMEOUT_MS);
    let status;
    let payload = null;
    try {
      const response = await fetch(pending.captureUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: body.text,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      status = response.status;
      try { payload = await response.json(); } catch { payload = null; }
    } catch {
      return { ok: false, error: timedOut ? TEXT.noAnswer : TEXT.unreachable };
    } finally {
      clearTimeout(timer);
    }

    const reply = readCaptureReply(status, payload);
    if (!reply.ok) {
      if (ticketIsGone(status, payload)) await clearPending(pending.ticketId);
      return reply;
    }

    // The server now holds its own refreshed pair. Take the used one out of
    // this browser so the tab cannot try to refresh it again.
    try {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'ISOLATED',
        func: clearPanelSession,
        args: [Object.values(SESSION_KEYS), pending.panelOrigin],
      });
    } catch {
      // The tab closes anyway, and the panel clears a dead sign-in by itself.
    }
    await clearPending(pending.ticketId);
    schedule(() => { void finish(tabId, pending); }, CLOSE_TAB_DELAY_MS);
    return { ok: true, account: reply.account };
  }

  /** Closes the panel tab and brings the console back to the front. */
  async function finish(tabId, pending) {
    try { await chrome.tabs.remove(tabId); } catch { /* already closed */ }
    if (pending.dashboardTabId === null) return;
    try { await chrome.tabs.update(pending.dashboardTabId, { active: true }); } catch { /* the console tab was closed */ }
    if (pending.dashboardWindowId === null) return;
    try { await chrome.windows.update(pending.dashboardWindowId, { focused: true }); } catch { /* the window was closed */ }
  }

  /** chrome.runtime.onMessage: messages from the popup. */
  async function handleInternal(message, sender) {
    if (!fromPopup(sender)) return { ok: false, error: TEXT.unknown };
    const type = message && typeof message === 'object' ? message.type : undefined;
    if (type === POPUP_MESSAGE.state) return { ok: true, state: await state(message.tabId) };
    if (type === POPUP_MESSAGE.send) return send(message.tabId);
    if (type === POPUP_MESSAGE.cancel) {
      await clearPending();
      return { ok: true };
    }
    if (type === POPUP_MESSAGE.openLogin) return openLogin();
    return { ok: false, error: TEXT.unknown };
  }

  return { handleExternal, handleInternal, refreshBadge };
}
