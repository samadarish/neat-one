// kineticRouter Connect: the toolbar popup. It only asks the service worker
// what to show and passes on the owner's clicks; it never sees a token.

import { POPUP_MESSAGE, TEXT, panelPattern, permissionNote } from './lib.js';

const view = document.getElementById('view');
let tabId = null;
let current = null;
let busy = false;
/** The sign-ins kept in this Chrome (names, accounts and state only). */
let kept = [];

async function ask(message) {
  // No answer can also mean the worker stopped while kineticRouter was taking the sign-in over.
  try {
    const reply = await chrome.runtime.sendMessage(message);
    return reply && typeof reply === 'object' ? reply : { ok: false, error: TEXT.noReply };
  } catch {
    return { ok: false, error: TEXT.noReply };
  }
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(label, kind, onClick) {
  const element = node('button', kind, label);
  element.type = 'button';
  element.disabled = busy;
  element.addEventListener('click', onClick);
  return element;
}

/** A sentence with one part in the host style, all as text nodes. */
function sentence(before, host, after) {
  const p = node('p');
  p.append(before, node('span', 'host', host), after);
  return p;
}

function render(state, note) {
  current = state;
  const parts = [];
  if (state.kind === 'idle') {
    parts.push(node('h1', '', 'Nothing to send'));
    parts.push(node('p', 'muted', 'Open a provider in kineticRouter and press Connect. Its sign-in page opens in a new tab. Sign in there, then click this button on that tab.'));
  } else if (state.kind === 'expired') {
    parts.push(node('h1', '', 'Connect expired'));
    parts.push(node('p', 'muted', TEXT.expired));
  } else if (state.kind === 'connected') {
    parts.push(node('h1', '', 'Connected'));
    parts.push(node('p', 'note ok', state.keptIn === 'chrome'
      ? `Connected as ${state.account}. The sign-in stays in this Chrome, and kineticRouter reads the panel through it while Chrome is open. This tab closes now.`
      : `Connected as ${state.account}. This tab closes now; you can carry on in kineticRouter.`));
  } else if (state.kind === 'elsewhere') {
    parts.push(node('h1', '', `Waiting for your sign-in to ${state.providerName}`));
    parts.push(sentence('This tab is not ', state.panelHost, '. Sign in there, then click this button on that tab.'));
    parts.push(actions([
      button('Open the sign-in page', 'primary', openLogin),
      button('Cancel connect', 'secondary', cancel),
    ]));
    parts.push(footer(state));
  } else if (state.kind === 'ready' && state.keptIn === 'chrome') {
    parts.push(node('h1', '', 'Keep this sign-in in Chrome for kineticRouter?'));
    parts.push(sentence('You are on ', state.panelHost, `. Once you are signed in here, press Send. The sign-in stays in this Chrome, and kineticRouter reads ${state.providerName} through it while Chrome is open.`));
    parts.push(actions([
      button(busy ? 'Sending…' : `Send: read ${state.providerName} through this Chrome`, 'primary', send),
      button('Cancel connect', 'secondary', cancel),
    ]));
    parts.push(node('p', 'muted', 'Close other tabs of this panel first. Do not press the panel’s Log out. Chrome asks once to let the extension reach this panel: choose Allow. If this window closes then, click the button again and press Send.'));
    parts.push(footer(state));
  } else if (state.kind === 'ready') {
    parts.push(node('h1', '', `Send this sign-in to kineticRouter?`));
    parts.push(sentence('You are on ', state.panelHost, `. Once you are signed in here, send it so kineticRouter can read ${state.providerName} for you.`));
    parts.push(actions([
      button(busy ? 'Sending…' : `Send this sign-in to kineticRouter (${state.providerName})`, 'primary', send),
      button('Cancel connect', 'secondary', cancel),
    ]));
    parts.push(node('p', 'muted', 'Do not press the panel’s Log out first. After sending, this tab closes by itself.'));
    parts.push(footer(state));
  }
  if (note) parts.push(node('p', `note ${note.tone}`, note.text));
  if (kept.length) parts.push(keptList());
  view.replaceChildren(...parts);
}

function actions(buttons) {
  const box = node('div', 'actions');
  box.append(...buttons);
  return box;
}

function footer(state) {
  return sentence('Goes only to ', state.dashboardHost, `. Expires in ${state.minutesLeft} min.`);
}

/** The sign-ins kept in this Chrome, each with Stop. */
function keptList() {
  const box = node('section', 'kept');
  for (const item of kept) {
    const row = node('div', 'kept-item');
    const text = node('div', 'kept-text');
    text.append(node('p', '', `Read through this Chrome: ${item.providerName} — ${item.account}`));
    text.append(item.ended
      ? node('p', 'kept-state bad', 'Ended: sign in again from kineticRouter.')
      : sentence('Working, on ', item.panelHost, '.'));
    row.append(text, button('Stop', 'secondary small', () => stopRelay(item)));
    box.append(row);
  }
  return box;
}

async function loadKept() {
  const reply = await ask({ type: POPUP_MESSAGE.relays });
  kept = reply.ok && Array.isArray(reply.relays) ? reply.relays : [];
}

async function refresh(note) {
  const [reply] = await Promise.all([ask({ type: POPUP_MESSAGE.state, tabId }), loadKept()]);
  if (!reply.ok || !reply.state) {
    render({ kind: 'idle' }, { tone: 'bad', text: reply.error || TEXT.unknown });
    return;
  }
  render(reply.state, note);
}

async function send() {
  if (busy || !current) return;
  if (current.keptIn === 'chrome') {
    // Chrome asks the owner only from a click, so this request comes first, before anything waits.
    const host = current.panelHost;
    let granted = false;
    try {
      granted = await chrome.permissions.request({ origins: [panelPattern(current.panelOrigin)] });
    } catch {
      granted = false;
    }
    if (!granted) {
      render(current, { tone: 'bad', text: permissionNote(host) });
      return;
    }
  }
  const keptIn = current.keptIn;
  busy = true;
  render(current, { tone: 'plain', text: keptIn === 'chrome' ? 'Sending… the extension is checking this sign-in with the panel.' : 'Sending… kineticRouter is checking this sign-in with the panel.' });
  const reply = await ask({ type: POPUP_MESSAGE.send, tabId });
  busy = false;
  if (reply.ok) {
    await loadKept();
    render({ kind: 'connected', account: reply.account || 'your account', keptIn: reply.keptIn === 'chrome' ? 'chrome' : null });
    return;
  }
  await refresh({ tone: 'bad', text: reply.error || TEXT.unknown });
}

async function cancel() {
  if (busy) return;
  await ask({ type: POPUP_MESSAGE.cancel });
  await refresh({ tone: 'plain', text: 'Connect cancelled.' });
}

async function openLogin() {
  if (busy) return;
  const reply = await ask({ type: POPUP_MESSAGE.openLogin });
  if (reply.ok) window.close();
  else await refresh({ tone: 'bad', text: reply.error || TEXT.unknown });
}

async function stopRelay(item) {
  if (busy) return;
  const reply = await ask({ type: POPUP_MESSAGE.stopRelay, providerId: item.providerId });
  await refresh(reply.ok
    ? { tone: 'plain', text: `Stopped. kineticRouter can no longer read ${item.providerName} through this Chrome. To start again, press Connect in kineticRouter.` }
    : { tone: 'bad', text: reply.error || TEXT.unknown });
}

async function init() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab && Number.isInteger(tab.id) ? tab.id : null;
  } catch {
    tabId = null;
  }
  await refresh();
}

void init();
