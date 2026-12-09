// kineticRouter Connect: the service worker. Listeners are registered at the
// top level so Chrome can wake the worker for them.

import { createConnect } from './connect.js';

const connect = createConnect({ chrome, fetch: (url, init) => fetch(url, init) });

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

// The pending connect is in memory storage, readable by this extension's own pages only.
// (This is Chrome's default; it is set again so a change of default cannot widen it.)
try {
  void chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
} catch {
  // Older Chrome: the default already applies.
}

void connect.refreshBadge().catch(() => {});
