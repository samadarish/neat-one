// kineticRouter Connect: the service worker. Listeners are registered at the
// top level so Chrome can wake the worker for them.

import { createConnect } from './connect.js';
import { RELAY_ALARM } from './lib.js';
import { createRelay } from './relay.js';

const relay = createRelay({ chrome, fetch: (url, init) => fetch(url, init) });
const connect = createConnect({ chrome, fetch: (url, init) => fetch(url, init), relay });

function answer(work, sendResponse) {
  work.then(sendResponse, () => sendResponse({ ok: false, error: 'Something went wrong in the extension. Try again.' }));
  return true; // the reply comes later
}

// From the console page (externally_connectable lists only the two console origins).
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) =>
  answer(connect.handleExternal(message, sender), sendResponse));

// From this extension's popup.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) =>
  answer(connect.handleInternal(message, sender), sendResponse));

// BrowserRelay: check in with the console while a sign-in is kept in Chrome.
// The alarm (every 30 s, set only while a pairing exists) restarts the loop
// after Chrome stopped the worker; only one loop ever runs.
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm && alarm.name === RELAY_ALARM) void relay.ensureRunning();
});
chrome.runtime.onStartup.addListener(() => { void relay.ensureRunning(); });
chrome.runtime.onInstalled.addListener(() => { void relay.ensureRunning(); });

// The pending connect is in memory storage, readable by this extension's own pages only.
// (This is Chrome's default; it is set again so a change of default cannot widen it.)
try {
  void chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
} catch {
  // Older Chrome: the default already applies.
}
// The sign-ins kept in Chrome: the same, for the extension's lasting storage.
void relay.protectStorage();

void connect.refreshBadge().catch(() => {});
void relay.ensureRunning();
