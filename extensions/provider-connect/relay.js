// kineticRouter Connect: BrowserRelay, what the service worker does for a
// sign-in kept in this Chrome. The chrome API, fetch, the clock and the timer
// are passed in so tests can replace them.
//
// Some Sub2API panels tie a sign-in to the browser and internet address it was
// made from (session binding), so the server cannot use it. Instead the worker
// checks in with the console (poll), makes the panel calls the server queued,
// from this Chrome, and posts each reply back (result).
//
// Rules kept here:
// - Tokens live only in chrome.storage.local (this extension's own storage),
//   under RELAYS_KEY. They are never sent to the server, never shown to the
//   popup and never logged. Nothing here writes to the console.
// - Only the calls in RELAY_ROUTES are made, on the pairing's own panel, plus
//   GET /api/v1/auth/me (the pairing check) and POST /api/v1/auth/refresh.
//   Never a sign-in, sign-out, password or payment path. No redirect is followed.
// - A call is made only while Chrome lets the extension reach that panel
//   (the optional host permission the owner allowed on Send).

import {
  PANEL_CHECK_TIMEOUT_MS,
  PANEL_SMALL_REPLY_BYTES,
  RELAYS_KEY,
  RELAY_ALARM,
  RELAY_ALARM_MINUTES,
  RELAY_KEEPALIVE_MS,
  RELAY_MAX_PAIRINGS,
  RELAY_MAX_POLL_FAILURES,
  RELAY_MAX_REPLY_BYTES,
  RELAY_MAX_RUNNING,
  RELAY_MIN_JOB_TIMEOUT_MS,
  RELAY_MIN_POLL_INTERVAL_MS,
  RELAY_PAIRING_HEADERS,
  RELAY_POLL_TIMEOUT_MS,
  RELAY_REFRESH_BEFORE_MS,
  RELAY_RESULT_TIMEOUT_MS,
  RELAY_RETRY_DELAY_MS,
  TEXT,
  checkRelayJob,
  cleanText,
  describePairing,
  isJobId,
  isProviderId,
  panelPattern,
  panelReason,
  readMeReply,
  readPairings,
  readPollReply,
  readRefreshReply,
} from './lib.js';

const ME_PATH = '/api/v1/auth/me?timezone=UTC';
const REFRESH_PATH = '/api/v1/auth/refresh';
const FAILURE_TEXT = Object.freeze({
  unreachable: TEXT.relayUnreachable,
  timeout: TEXT.relayTimeout,
  too_large: TEXT.relayTooLarge,
  redirected: TEXT.relayRedirected,
});

const failed = (failure, message) => ({ kind: 'failed', failure, message: cleanText(message, 300) });
const refused = message => failed('refused', message);

/** Reads a reply's body as text, at most `maxBytes` of it (streamed, so a huge reply is never held whole). */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-length') : Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel(); } catch { /* nothing more to read */ }
    return { tooLarge: true };
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return new TextEncoder().encode(text).length > maxBytes ? { tooLarge: true } : { text };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* the reply is dropped */ }
      return { tooLarge: true };
    }
    text += decoder.decode(value, { stream: true });
  }
  return { text: text + decoder.decode() };
}

export function createRelay({ chrome, fetch, now = () => Date.now(), schedule = (fn, ms) => setTimeout(fn, ms) }) {
  /** Storage changes run one after another, so a renewal, a forget and a new pairing never overwrite each other. */
  let writes = Promise.resolve();
  /** The one renewal per provider in progress. */
  const renewing = new Map();
  /** The loop, while it runs; `again`: a pairing arrived while it was stopping. */
  let loop = null;
  let again = false;
  /** Panel calls waiting for a slot, running, and their job IDs (a job handed over twice runs once). */
  const waiting = [];
  let running = 0;
  const inFlight = new Set();
  const activeJobs = new Set();

  const sleep = ms => new Promise(resolve => { schedule(resolve, ms); });

  // ----- storage -----------------------------------------------------------

  async function readRelays() {
    const stored = await chrome.storage.local.get(RELAYS_KEY);
    return readPairings(stored ? stored[RELAYS_KEY] : undefined);
  }

  /** Reads the pairings, lets `change` edit them, and writes them back; returns what `change` returns. */
  function updateRelays(change) {
    const run = writes.then(async () => {
      const relays = await readRelays();
      const result = change(relays);
      await chrome.storage.local.set({ [RELAYS_KEY]: { ...relays } });
      return result;
    });
    writes = run.catch(() => {});
    return run;
  }

  const own = (relays, providerId) => (isProviderId(providerId) && Object.hasOwn(relays, providerId) ? relays[providerId] : undefined);

  async function storedPairing(providerId) {
    return own(await readRelays(), providerId);
  }

  async function ensureAlarm() {
    try {
      const existing = await chrome.alarms.get(RELAY_ALARM);
      if (!existing) await chrome.alarms.create(RELAY_ALARM, { periodInMinutes: RELAY_ALARM_MINUTES });
    } catch {
      // Without the alarm the loop still runs while the worker is awake.
    }
  }

  async function clearAlarm() {
    try { await chrome.alarms.clear(RELAY_ALARM); } catch { /* none set */ }
  }

  async function allowed(origin) {
    try {
      return (await chrome.permissions.contains({ origins: [panelPattern(origin)] })) === true;
    } catch {
      return false;
    }
  }

  // ----- calls to the panel ------------------------------------------------

  /**
   * One call to the panel from this Chrome: no cookies, no cache, no referrer,
   * and no redirect followed. Answers `{ kind: 'reply', status, contentType,
   * body }` or `{ kind: 'failed', failure, message }`.
   */
  async function panelCall(origin, path, { method, headers, body, timeoutMs, maxBytes }) {
    let url;
    try { url = new URL(`${origin}${path}`); } catch { return refused(TEXT.relayRoute); }
    if (url.origin !== origin) return refused(TEXT.relayRoute);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
      let response;
      try {
        response = await fetch(url.href, {
          method,
          headers,
          ...(body !== null ? { body } : {}),
          credentials: 'omit',
          redirect: 'manual',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        });
      } catch {
        return timedOut ? failed('timeout', FAILURE_TEXT.timeout) : failed('unreachable', FAILURE_TEXT.unreachable);
      }
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        try { await response.body?.cancel(); } catch { /* not read */ }
        return failed('redirected', FAILURE_TEXT.redirected);
      }
      let read;
      try {
        read = await readCapped(response, maxBytes);
      } catch {
        return timedOut ? failed('timeout', FAILURE_TEXT.timeout) : failed('unreachable', FAILURE_TEXT.unreachable);
      }
      if (read.tooLarge) return failed('too_large', FAILURE_TEXT.too_large);
      const type = response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-type') : '';
      return { kind: 'reply', status: response.status, contentType: cleanText(type ?? '', 200), body: read.text };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * POST /api/v1/auth/refresh with the stored refresh token. `ok` with the
   * new pair; `ended` with the panel's 401 or 403 reply (that sign-in is
   * over); otherwise a failure (the panel could not be asked: not an ending).
   */
  async function renew(origin, refreshToken) {
    const reply = await panelCall(origin, REFRESH_PATH, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      timeoutMs: PANEL_CHECK_TIMEOUT_MS,
      maxBytes: PANEL_SMALL_REPLY_BYTES,
    });
    if (reply.kind === 'failed') {
      return { ok: false, outcome: reply.failure === 'timeout' ? reply : failed('unreachable', TEXT.relayRenewFailed) };
    }
    if (reply.status === 401 || reply.status === 403) return { ok: false, ended: true, reply };
    const parsed = readRefreshReply(reply.status, reply.body, now());
    if (!parsed.ok) return { ok: false, outcome: failed('unreachable', parsed.error) };
    return { ok: true, tokens: parsed.tokens };
  }

  /**
   * Renews one pairing's sign-in, once at a time per provider. The new pair is
   * stored before anything uses it. When the panel refuses the renewal, the
   * pairing is marked ended (its tokens dropped, the entry kept for the popup).
   */
  function renewPairing(pairing) {
    const { providerId } = pairing;
    let shared = renewing.get(providerId);
    if (shared) return shared;
    shared = (async () => {
      // A renewal that finished just before this one started has already stored a newer pair: a refresh
      // token is used once, so it must not be sent again.
      const latest = await storedPairing(providerId);
      if (!latest || latest.secret !== pairing.secret) return { ok: false, outcome: refused(TEXT.relayStopped) };
      if (latest.ended) return { ok: false, outcome: refused(TEXT.relayEnded) };
      if (latest.refreshToken !== pairing.refreshToken) return { ok: true };
      const result = await renew(latest.panelOrigin, latest.refreshToken);
      if (result.ok) {
        const kept = await updateRelays(relays => {
          const current = own(relays, providerId);
          if (!current || current.ended || current.secret !== latest.secret || current.refreshToken !== latest.refreshToken) return false;
          relays[providerId] = { ...current, ...result.tokens };
          return true;
        });
        return kept ? { ok: true } : { ok: false, outcome: refused(TEXT.relayStopped) };
      }
      if (result.ended) {
        await updateRelays(relays => {
          const current = own(relays, providerId);
          if (!current || current.secret !== latest.secret || current.refreshToken !== latest.refreshToken) return;
          const reason = panelReason(result.reply.body) ?? `HTTP ${result.reply.status}`;
          relays[providerId] = { ...current, accessToken: null, refreshToken: null, expiresAt: null, ended: { at: now(), reason: cleanText(reason, 300) } };
        });
        // The server learns from this reply that the sign-in is over.
        return { ok: false, outcome: { kind: 'reply', status: result.reply.status, contentType: result.reply.contentType, body: result.reply.body } };
      }
      return result;
    })().finally(() => { renewing.delete(providerId); });
    renewing.set(providerId, shared);
    return shared;
  }

  /**
   * The pairing with a sign-in newer than `staleToken`: when another call has
   * already renewed it, the stored pair is used as it is.
   */
  async function fresher(providerId, staleToken) {
    const current = await storedPairing(providerId);
    if (!current) return { ok: false, outcome: refused(TEXT.relayStopped) };
    if (current.ended) return { ok: false, outcome: refused(TEXT.relayEnded) };
    if (current.accessToken !== staleToken) return { ok: true, pairing: current };
    const renewed = await renewPairing(current);
    if (!renewed.ok) return renewed;
    const after = await storedPairing(providerId);
    if (!after || after.ended) return { ok: false, outcome: refused(after ? TEXT.relayEnded : TEXT.relayStopped) };
    return { ok: true, pairing: after };
  }

  // ----- the pairing check (Send, for a sign-in kept in Chrome) -------------

  /**
   * Asks the panel, from this worker, who the tab's sign-in belongs to. A
   * panel with session binding refuses it here when it would refuse the relay.
   * Renews once when the access token has expired. Returns the account and
   * the pair to keep (the renewed one, when it was renewed).
   */
  async function checkSignIn(origin, session) {
    let tokens = { accessToken: session.accessToken, refreshToken: session.refreshToken, expiresAt: session.expiresAt ?? null };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reply = await panelCall(origin, ME_PATH, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${tokens.accessToken}` },
        body: null,
        timeoutMs: PANEL_CHECK_TIMEOUT_MS,
        maxBytes: PANEL_SMALL_REPLY_BYTES,
      });
      if (reply.kind === 'failed') {
        const error = { timeout: TEXT.panelSlow, redirected: TEXT.panelRedirected, too_large: TEXT.panelOdd }[reply.failure] ?? TEXT.panelUnreachable;
        return { ok: false, error };
      }
      const verdict = readMeReply(reply.status, reply.body);
      if (verdict.ok) return { ok: true, account: verdict.account, tokens };
      if (!verdict.expired || attempt > 0) return { ok: false, error: verdict.error ?? TEXT.panelRefused };
      const renewed = await renew(origin, tokens.refreshToken);
      if (renewed.ended) return { ok: false, error: panelReason(renewed.reply.body) === 'SESSION_BINDING_MISMATCH' ? TEXT.bindingMismatch : TEXT.panelEnded };
      if (!renewed.ok) return { ok: false, error: renewed.outcome.failure === 'timeout' ? TEXT.panelSlow : TEXT.panelUnreachable };
      tokens = renewed.tokens;
    }
    return { ok: false, error: TEXT.panelRefused };
  }

  // ----- jobs ----------------------------------------------------------------

  /** What happened to one job: the panel's reply, or why it was not made or not answered. */
  async function jobOutcome(job, pairing, receivedAt) {
    if (pairing.ended) return refused(TEXT.relayEnded);
    const call = checkRelayJob(job);
    if (!call.ok) return refused(call.message);
    if (!(await allowed(pairing.panelOrigin))) return refused(TEXT.relayNoPermission);
    // The server's clock for this job started when it was handed over.
    const timeoutMs = call.timeoutMs - Math.max(0, now() - receivedAt);
    if (timeoutMs < RELAY_MIN_JOB_TIMEOUT_MS) return refused(TEXT.relayWaited);

    let current = pairing;
    if (current.expiresAt !== null && current.expiresAt - now() < RELAY_REFRESH_BEFORE_MS) {
      const fresh = await fresher(current.providerId, current.accessToken);
      if (!fresh.ok) return fresh.outcome;
      current = fresh.pairing;
    }
    const send = signedIn => panelCall(signedIn.panelOrigin, call.path, {
      method: call.method,
      headers: { ...call.headers, authorization: `Bearer ${signedIn.accessToken}` },
      body: call.body,
      timeoutMs,
      maxBytes: RELAY_MAX_REPLY_BYTES,
    });
    let reply = await send(current);
    if (reply.kind === 'reply' && reply.status === 401 && panelReason(reply.body) === 'TOKEN_EXPIRED') {
      const fresh = await fresher(current.providerId, current.accessToken);
      if (!fresh.ok) return fresh.outcome;
      reply = await send(fresh.pairing);
    }
    return reply;
  }

  /** Posts one job's outcome to the pairing's result address, named by the pairing headers. One try. */
  async function report(pairing, jobId, outcome) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_RESULT_TIMEOUT_MS);
    try {
      const response = await fetch(pairing.resultUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          [RELAY_PAIRING_HEADERS.provider]: pairing.providerId,
          [RELAY_PAIRING_HEADERS.secret]: pairing.secret,
        },
        body: JSON.stringify({ jobId, outcome }),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      try { await response.body?.cancel(); } catch { /* the answer ({ accepted }) changes nothing here */ }
    } catch {
      // Not retried: the server gives up on the job by itself.
    } finally {
      clearTimeout(timer);
    }
  }

  async function runJob(job, pollUrl, receivedAt) {
    const pairing = await storedPairing(job.providerId);
    // Only the console that holds this pairing may ask for its calls; anything else is not answered at all.
    if (!pairing || pairing.pollUrl !== pollUrl) return;
    const outcome = await jobOutcome(job, pairing, receivedAt);
    await report(pairing, job.jobId, outcome);
  }

  function pump() {
    while (running < RELAY_MAX_RUNNING && waiting.length) {
      const start = waiting.shift();
      running += 1;
      start();
    }
  }

  function dispatch(job, pollUrl) {
    if (!isJobId(job.jobId) || !isProviderId(job.providerId) || activeJobs.has(job.jobId)) return;
    const receivedAt = now();
    activeJobs.add(job.jobId);
    let done;
    const finished = new Promise(resolve => { done = resolve; });
    inFlight.add(finished);
    waiting.push(() => {
      void runJob(job, pollUrl, receivedAt).catch(() => {}).finally(() => {
        running -= 1;
        activeJobs.delete(job.jobId);
        inFlight.delete(finished);
        pump();
        done();
      });
    });
    pump();
  }

  /** Before the next poll, waits until every call handed over has started, reading storage now and then so Chrome keeps the worker running. */
  async function waitForRoom() {
    while (waiting.length) {
      await Promise.race([...inFlight, sleep(RELAY_KEEPALIVE_MS)]);
      try { await chrome.storage.local.get(RELAYS_KEY); } catch { /* only a keep-alive */ }
    }
  }

  // ----- the poll loop -----------------------------------------------------

  async function poll(pollUrl, pairings) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_POLL_TIMEOUT_MS);
    try {
      const response = await fetch(pollUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ pairings: pairings.map(({ providerId, secret }) => ({ providerId, secret })) }),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      return readPollReply(response.status, payload);
    } catch {
      return { kind: 'failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Drops the pairings the server no longer has; only ones this poll named, with the secret it sent. */
  async function forget(pairings, providerIds) {
    const sent = new Map(pairings.map(pairing => [pairing.providerId, pairing.secret]));
    const named = providerIds.filter(providerId => sent.has(providerId));
    if (!named.length) return;
    await updateRelays(relays => {
      for (const providerId of named) {
        const current = own(relays, providerId);
        // A newer pairing for the same provider (Connect again) keeps its place.
        if (current && current.secret === sent.get(providerId)) delete relays[providerId];
      }
    });
  }

  async function runLoop() {
    const failures = new Map();
    const stopped = new Set();
    for (;;) {
      const started = now();
      const live = Object.values(await readRelays()).filter(pairing => !pairing.ended);
      if (!live.length) {
        await clearAlarm();
        return;
      }
      await ensureAlarm();
      const batches = [];
      const byPollUrl = new Map();
      for (const pairing of live) {
        if (stopped.has(pairing.pollUrl)) continue;
        const list = byPollUrl.get(pairing.pollUrl) ?? [];
        list.push(pairing);
        byPollUrl.set(pairing.pollUrl, list);
      }
      for (const [pollUrl, list] of byPollUrl) {
        for (let index = 0; index < list.length; index += RELAY_MAX_PAIRINGS) batches.push({ pollUrl, pairings: list.slice(index, index + RELAY_MAX_PAIRINGS) });
      }
      // Every console answered 429 or failed three times in a row: the alarm starts the loop again.
      if (!batches.length) return;

      await waitForRoom();
      const results = await Promise.all(batches.map(batch => poll(batch.pollUrl, batch.pairings)));
      const failedNow = new Set();
      for (const [index, result] of results.entries()) {
        const { pollUrl, pairings } = batches[index];
        if (result.kind === 'busy') { stopped.add(pollUrl); continue; }
        if (result.kind === 'failed') { failedNow.add(pollUrl); continue; }
        if (result.forget.length) await forget(pairings, result.forget);
        for (const job of result.jobs) dispatch(job, pollUrl);
      }
      for (const pollUrl of byPollUrl.keys()) {
        if (!failedNow.has(pollUrl)) { failures.delete(pollUrl); continue; }
        const count = (failures.get(pollUrl) ?? 0) + 1;
        failures.set(pollUrl, count);
        if (count >= RELAY_MAX_POLL_FAILURES) stopped.add(pollUrl);
      }
      const pause = failedNow.size ? RELAY_RETRY_DELAY_MS : RELAY_MIN_POLL_INTERVAL_MS - (now() - started);
      if (pause > 0) await sleep(pause);
    }
  }

  /** Starts the loop unless it runs; resolves when it has stopped and its calls have finished. */
  function ensureRunning() {
    if (loop) return loop;
    loop = (async () => {
      try {
        do {
          do {
            again = false;
            try { await runLoop(); } catch { /* storage failed: the alarm tries again */ }
          } while (again);
          await Promise.allSettled([...inFlight]);
        } while (again);
      } finally {
        loop = null;
      }
    })();
    return loop;
  }

  // ----- what connect.js and the popup use ---------------------------------

  /** Keeps a new pairing (replacing one for the same provider) and starts checking in for it. */
  async function addPairing(pairing) {
    await updateRelays(relays => { relays[pairing.providerId] = pairing; });
    await ensureAlarm();
    if (loop) again = true;
    void ensureRunning();
  }

  /** The popup's list: names, accounts and state only. */
  async function list() {
    return Object.values(await readRelays())
      .sort((a, b) => a.pairedAt - b.pairedAt)
      .map(describePairing);
  }

  /** Forgets one pairing, tokens included. */
  async function stop(providerId) {
    if (!isProviderId(providerId)) return { ok: false, error: TEXT.unknown };
    const live = await updateRelays(relays => {
      delete relays[providerId];
      return Object.values(relays).some(pairing => !pairing.ended);
    });
    if (!live) await clearAlarm();
    return { ok: true };
  }

  /** Only this extension's own pages may read its lasting storage (no content script ever runs). */
  async function protectStorage() {
    try { await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }); } catch { /* older Chrome */ }
  }

  return { ensureRunning, addPairing, checkSignIn, list, stop, protectStorage };
}
