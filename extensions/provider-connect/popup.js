// kineticRouter Connect: the toolbar popup. It only asks the service worker
// what to show and passes on the owner's clicks; it never sees a token.

import { POPUP_MESSAGE, TEXT } from './lib.js';

const view = document.getElementById('view');
let tabId = null;
let current = null;
let busy = false;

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
    parts.push(node('p', 'note ok', `Connected as ${state.account}. This tab closes now; you can carry on in kineticRouter.`));
  } else if (state.kind === 'elsewhere') {
    parts.push(node('h1', '', `Waiting for your sign-in to ${state.providerName}`));
    parts.push(sentence('This tab is not ', state.panelHost, '. Sign in there, then click this button on that tab.'));
    parts.push(actions([
      button('Open the sign-in page', 'primary', openLogin),
      button('Cancel connect', 'secondary', cancel),
    ]));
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

async function refresh(note) {
  const reply = await ask({ type: POPUP_MESSAGE.state, tabId });
  if (!reply.ok || !reply.state) {
    render({ kind: 'idle' }, { tone: 'bad', text: reply.error || TEXT.unknown });
    return;
  }
  render(reply.state, note);
}

async function send() {
  if (busy || !current) return;
  busy = true;
  render(current, { tone: 'plain', text: 'Sending… kineticRouter is checking this sign-in with the panel.' });
  const reply = await ask({ type: POPUP_MESSAGE.send, tabId });
  busy = false;
  if (reply.ok) {
    render({ kind: 'connected', account: reply.account || 'your account' });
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
