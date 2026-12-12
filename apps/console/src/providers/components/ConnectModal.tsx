import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ExternalLink, LoaderCircle, Lock, PlugZap, RefreshCw, XCircle } from 'lucide-react';
import { PROVIDER_CONNECT_DASHBOARD_ORIGINS, PROVIDER_CONNECT_TICKET_TTL_MS, type ConnectTicket, type Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { PortalApiError } from '../../lib/api';
import { CHROME_RELAY_VERSION, CONNECT_LIVE_ONLY, browserSession, cancelInExtension, connectOriginAllowed, findExtension, mintConnectTicket, olderThan, startInExtension, useConnectStatus } from '../lib/connect';
import { refreshReads, touchedBy, useUpstreamsMeta } from '../lib/upstreams';
import { originOrNull } from '../lib/addresses';

type Phase =
  | { step: 'checking' }
  | { step: 'demo' }
  | { step: 'missing' }
  /** Installed, but too old to keep a sign-in in Chrome. */
  | { step: 'outdated'; version?: string }
  | { step: 'ready'; version?: string }
  | { step: 'starting' }
  /** `until`: when the ticket ends on this computer's clock (ms), counted from when it arrived. */
  | { step: 'waiting'; ticketId: string; until: number; panelLoginUrl: string }
  | { step: 'connected'; account: string | null; message: string | null }
  | { step: 'failed'; message: string }
  | { step: 'expired' };

const messageOf = (error: unknown, fallback: string) => error instanceof Error && error.message ? error.message : fallback;
const clock = (time: number) => new Date(time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
/**
 * A little past the ticket's 10 minutes before this page gives up by itself.
 * The 10 minutes are counted on this computer's clock from when the ticket
 * arrived, because the ticket's own expiresAt comes from the server's clock,
 * which may differ by minutes; the server's answer (expired) usually comes first.
 */
const EXPIRY_GRACE_MS = 60_000;

/**
 * Connect, for a Sub2API panel whose sign-in has a captcha: finds the
 * kineticRouter Connect extension (or says how to install it), mints a
 * ticket, gives it to the extension, which opens the panel's sign-in page,
 * then waits for the owner to sign in and press Send. The ticket's secret
 * goes only to the extension and is dropped here once sent; no panel token
 * ever reaches this page.
 *
 * Open while `upstream` is set. `pollMs`: how often the result is read.
 */
export function ConnectModal({ upstream, onClose, onConnected, pollMs = 2_000 }: {
  upstream: Upstream | undefined;
  onClose(): void;
  onConnected?(upstream: Upstream, account: string | null): void;
  pollMs?: number;
}) {
  const meta = useUpstreamsMeta();
  const mode = meta.data?.mode;
  const client = useQueryClient();
  const [phase, setPhase] = useState<Phase>({ step: 'checking' });
  // Each check or start belongs to one opening of the dialog: answers that arrive after it closed or moved on are dropped.
  const run = useRef(0);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const connected = useRef(onConnected);
  connected.current = onConnected;
  const upstreamId = upstream?.id;
  // The sign-in stays in Chrome (BrowserRelay): the extension reads the panel from there, and needs version 0.2.0 or later.
  const chrome = Boolean(upstream && browserSession(upstream)?.keptIn === 'chrome');
  const chromeRef = useRef(chrome);
  chromeRef.current = chrome;

  const check = useCallback(async () => {
    const mine = ++run.current;
    setPhase({ step: 'checking' });
    const found = await findExtension();
    if (mine !== run.current) return;
    if (!found.installed) setPhase({ step: 'missing' });
    else if (chromeRef.current && olderThan(found.version, CHROME_RELAY_VERSION)) setPhase({ step: 'outdated', version: found.version });
    else setPhase({ step: 'ready', version: found.version });
  }, []);

  useEffect(() => {
    if (!upstreamId) return;
    if (!mode) { setPhase({ step: 'checking' }); return; }
    if (mode !== 'live') { run.current++; setPhase({ step: 'demo' }); return; }
    void check();
    return () => { run.current++; };
  }, [upstreamId, mode, check]);

  // Leaving the page while a connect is awaited: the extension forgets it (only it, not a newer one from another tab).
  useEffect(() => () => {
    const last = phaseRef.current;
    if (last.step === 'waiting') cancelInExtension(last.ticketId);
  }, []);

  const start = async () => {
    if (!upstream) return;
    const mine = ++run.current;
    setPhase({ step: 'starting' });
    let ticket: ConnectTicket | undefined;
    try {
      ticket = await mintConnectTicket(upstream.id);
    } catch (error) {
      if (mine === run.current) setPhase({ step: 'failed', message: messageOf(error, 'The connect could not start.') });
      return;
    }
    // Closed (or moved on) while the ticket was being made: the extension is never told, so no sign-in tab opens, and the ticket expires unused.
    if (mine !== run.current) { ticket = undefined; return; }
    const { ticketId, panelLoginUrl } = ticket;
    const reply = await startInExtension(ticket);
    // The secret was for the extension only; nothing here keeps it.
    ticket = undefined;
    if (mine !== run.current) { if (reply?.ok) cancelInExtension(ticketId); return; }
    if (!reply) setPhase({ step: 'failed', message: 'The Connect extension did not answer. Reload it in chrome://extensions (brave://extensions in Brave), then try again.' });
    else if (!reply.ok) setPhase({ step: 'failed', message: reply.error });
    else setPhase({ step: 'waiting', ticketId, until: Date.now() + PROVIDER_CONNECT_TICKET_TTL_MS, panelLoginUrl });
  };

  const status = useConnectStatus(upstreamId ?? '', phase.step === 'waiting' ? phase.ticketId : undefined, pollMs);
  useEffect(() => {
    if (phase.step !== 'waiting') return;
    const data = status.data;
    if (data?.state === 'connected') {
      setPhase({ step: 'connected', account: data.account, message: data.message });
      // Its list row and page; the sync the server starts is followed from there (lib/upstreams.ts).
      void refreshReads(client, upstreamId ? touchedBy.connect(upstreamId) : touchedBy.everything);
      if (upstream) connected.current?.(upstream, data.account);
    } else if (data?.state === 'failed') {
      // The ticket is used up: the extension forgets it and clears its badge.
      cancelInExtension(phase.ticketId);
      setPhase({ step: 'failed', message: data.message ?? 'The panel did not accept this sign-in.' });
    } else if (data?.state === 'expired' || phase.until + EXPIRY_GRACE_MS < Date.now()) {
      cancelInExtension(phase.ticketId);
      setPhase({ step: 'expired' });
    } else if (status.error instanceof PortalApiError && status.error.status === 404) {
      cancelInExtension(phase.ticketId);
      setPhase({ step: 'failed', message: 'This server no longer knows that connect.' });
    }
    // Read again on every poll, so the expiry is checked even while the answer stays the same.
  }, [status.data, status.dataUpdatedAt, status.error, status.errorUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => {
    // While starting, the start itself is dropped (or cancelled by its ticket once the extension answers): see start().
    if (phase.step === 'waiting') cancelInExtension(phase.ticketId);
    run.current++;
    // Stops the polling; the dialog fades out showing what it showed.
    if (phase.step !== 'connected') setPhase({ step: 'checking' });
    onClose();
  };

  const panelOrigin = upstream ? originOrNull(upstream.baseUrl) ?? upstream.baseUrl : '';
  const live = phase.step !== 'demo';
  const openButton = (label = 'Open the sign-in page') => <button className="button button-primary" onClick={() => void start()}
    disabled={phase.step !== 'ready'} title={live ? undefined : CONNECT_LIVE_ONLY}>
    {phase.step === 'starting' ? <LoaderCircle className="spin" size={15} /> : <PlugZap size={15} />} {phase.step === 'starting' ? 'Opening…' : label}
  </button>;
  const cancel = <button className="button button-secondary" onClick={close}>Cancel</button>;
  const footer = phase.step === 'connected' ? <button className="button button-primary" onClick={close}>Done</button>
    : phase.step === 'missing' || phase.step === 'outdated' ? <>{cancel}<button className="button button-primary" onClick={() => void check()}><RefreshCw size={15} /> Check again</button></>
    : phase.step === 'failed' || phase.step === 'expired' ? <><button className="button button-secondary" onClick={close}>Close</button><button className="button button-primary" onClick={() => void check()}><RefreshCw size={15} /> Try again</button></>
    : phase.step === 'waiting' ? cancel
    : phase.step === 'demo' ? <><button className="button button-secondary" onClick={close}>Close</button>{openButton()}</>
    : <>{cancel}{openButton()}</>;

  return <Modal open={Boolean(upstream)} title={`Connect ${upstream?.name ?? ''}`}
    description={chrome
      ? 'Sign in to the panel yourself in Chrome, captcha included. The sign-in stays in Chrome: the kineticRouter Connect extension reads the panel from there for this server, while Chrome is open. No password or token reaches kineticRouter.'
      : 'Sign in to the panel yourself, captcha included, and hand that sign-in to this server with the kineticRouter Connect extension. Your password never reaches kineticRouter, and the server keeps the sign-in alive from then on.'}
    onClose={close} footer={footer}>
    <div className="pd-form pd-connect">
      {phase.step === 'demo' && <p className="pd-hint pd-writes-off" role="note"><Lock size={13} aria-hidden="true" /> {CONNECT_LIVE_ONLY} This demo shows sample data and contacts no panel.</p>}
      {phase.step === 'checking' && <p className="pd-connect-wait" role="status"><LoaderCircle className="spin" size={15} /> Looking for the kineticRouter Connect extension…</p>}
      {phase.step === 'missing' && <InstallSteps />}
      {phase.step === 'outdated' && <div className="pd-connect-install">
        <div className="pd-connect-head"><strong>Update the kineticRouter Connect extension</strong><span className="pd-muted">Keeping a sign-in in Chrome needs version {CHROME_RELAY_VERSION} or later{phase.version ? `; this Chrome has ${phase.version}` : ''}.</span></div>
        <ol className="pd-connect-steps">
          <li><strong>Open <code>chrome://extensions</code>.</strong><span>Type it in the address bar: web pages cannot link to it.</span></li>
          <li><strong>Press the reload button on kineticRouter Connect.</strong><span>It loads the newer copy from <code>extensions/provider-connect</code> in your kineticRouter repository.</span></li>
          <li><strong>Come back here and press Check again.</strong></li>
        </ol>
      </div>}
      {(phase.step === 'ready' || phase.step === 'starting' || phase.step === 'demo') && <>
        <Steps opened={false} panelOrigin={panelOrigin} chrome={chrome} />
        {phase.step !== 'demo' && <p className="pd-hint">{chrome
          ? 'The password, the captcha and the sign-in stay in your Chrome. Chrome then reads only this panel for kineticRouter, and only the calls the dashboard makes; it works while Chrome is open.'
          : 'The password and the captcha stay between you and the panel. Only the sign-in the panel gives back is sent, straight to this server.'}{phase.step === 'ready' && phase.version ? ` (Extension ${phase.version}.)` : ''}</p>}
      </>}
      {phase.step === 'waiting' && <>
        <Steps opened panelOrigin={panelOrigin} chrome={chrome} />
        <p className="pd-connect-wait" role="status"><LoaderCircle className="spin" size={15} /> Waiting for the sign-in. This connect works until {clock(phase.until)}.</p>
        <p className="pd-hint">Closed that tab? <a className="pd-link" href={phase.panelLoginUrl} target="_blank" rel="noopener noreferrer">Open the sign-in page again <ExternalLink size={12} /></a></p>
        {status.error && !(status.error instanceof PortalApiError && status.error.status === 404) && <p className="pd-hint">Could not check just now ({status.error.message}). Still trying.</p>}
      </>}
      {phase.step === 'connected' && <div className="pd-test ok" role="status">
        <CheckCircle2 size={17} />
        <div>
          <strong>Connected as {phase.account ?? 'your account on the panel'}</strong>
          <span>{chrome
            ? 'The sign-in stays in your Chrome, and a sync has started through it: groups, prices and balance appear in a moment. Keep Chrome open for syncs and tests of this provider.'
            : 'The server keeps this sign-in alive from now on, and has started a sync: groups, prices and balance appear in a moment.'}</span>
          {phase.message && <span className="pd-text-warning">{phase.message}</span>}
        </div>
      </div>}
      {phase.step === 'failed' && <div className="pd-test failed" role="alert">
        <XCircle size={17} />
        <div><strong>The sign-in was not connected</strong><span>{phase.message}</span></div>
      </div>}
      {phase.step === 'expired' && <div className="pd-test failed" role="alert">
        <XCircle size={17} />
        <div><strong>This connect expired</strong><span>No sign-in arrived within 10 minutes. Try again, and press Send in the extension once you are signed in.</span></div>
      </div>}
    </div>
  </Modal>;
}

/** The three steps, with the first ticked once the sign-in page is open. `chrome`: the sign-in stays in Chrome. */
function Steps({ opened, panelOrigin, chrome = false }: { opened: boolean; panelOrigin: string; chrome?: boolean }) {
  return <ol className="pd-connect-steps">
    <li className={opened ? 'done' : 'current'}><strong>Open the sign-in page</strong><span>{opened ? 'It opened in a new tab.' : `${panelOrigin}/login opens in a new tab.`}</span></li>
    <li className={opened ? 'current' : ''}><strong>Sign in on the tab that opened and solve the captcha.</strong>{chrome && <span>Close other tabs of this panel first.</span>}</li>
    {chrome
      ? <li className={opened ? 'current' : ''}><strong>Then click the kineticRouter button in the toolbar, press Send, and choose Allow when Chrome asks.</strong><span>The tab closes by itself once Chrome is paired with this server.</span></li>
      : <li className={opened ? 'current' : ''}><strong>Then click the kineticRouter button in the toolbar and press Send.</strong><span>The tab closes by itself once the sign-in is handed over.</span></li>}
  </ol>;
}

/** How to install the extension in Chrome or Brave, once. */
function InstallSteps() {
  const origin = globalThis.location?.origin ?? '';
  return <div className="pd-connect-install">
    <div className="pd-connect-head"><strong>Install the kineticRouter Connect extension first</strong><span className="pd-muted">Once, in Chrome or Brave on this computer: the browser you sign in to panels with.</span></div>
    <ol className="pd-connect-steps">
      <li><strong>Open <code>chrome://extensions</code> in Chrome, or <code>brave://extensions</code> in Brave.</strong><span>Type it in the address bar: web pages cannot link to it.</span></li>
      <li><strong>Turn on Developer mode,</strong><span>top right of that page.</span></li>
      <li><strong>Press Load unpacked and choose the folder <code>extensions/provider-connect</code></strong><span>in your kineticRouter repository.</span></li>
      <li><strong>Pin it,</strong><span>from the puzzle-piece button in the toolbar, so its button is easy to find.</span></li>
      <li><strong>Come back here and press Check again.</strong></li>
    </ol>
    {!connectOriginAllowed(origin) && <p className="pd-hint pd-text-warning">The extension answers only on {PROVIDER_CONNECT_DASHBOARD_ORIGINS.join(' and ')}. This page is at {origin || 'another address'}, so open the dashboard at one of those.</p>}
  </div>;
}
