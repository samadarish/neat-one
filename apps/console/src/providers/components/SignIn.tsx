import { Pencil, PlugZap } from 'lucide-react';
import type { Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Fact } from './Layout';
import { CONNECT_LIVE_ONLY, browserSignInDetail, browserSignInText, chromeState, connectLabel, connectProblem, keptInChrome } from '../lib/connect';
import { useDashboardMode } from '../lib/upstreams';
import { dateTime } from '../lib/format';

/**
 * How the dashboard signs in to a provider's panel, written the same way on
 * the provider page and in the list. A browser sign-in that the panel ended
 * (or that was never handed over) is red, says why, and offers Connect.
 */

/** The Sign-in fact on a provider page. Password and token sign-ins change in the form; a browser sign-in is connected again. */
export function SignInFact({ upstream, onEdit, onConnect }: { upstream: Upstream; onEdit(): void; onConnect(): void }) {
  const { live } = useDashboardMode();
  const { auth } = upstream;
  if (auth.method === 'browser_session') {
    const urgent = auth.state === 'needs_connect';
    const connect = <button className={`pd-fact-edit${urgent ? ' pd-fact-urgent' : ''}`} onClick={onConnect} disabled={!live} title={live ? 'Sign in on the panel in your browser and hand it to this server' : CONNECT_LIVE_ONLY}>
      <PlugZap size={12} /> {connectLabel(auth)}
    </button>;
    if (urgent) {
      const problem = connectProblem(auth);
      return <Fact label="Sign-in" action={connect} value={<span className="pd-text-danger">{problem.title}</span>} helper={problem.reason} />;
    }
    const chrome = chromeState(auth);
    if (chrome) {
      return <Fact label="Sign-in" action={connect} value="Kept in Chrome"
        title={chrome.online ? 'The panel is read through your Chrome while it is open.' : 'Syncs and tests of this provider wait until Chrome checks in again: open Chrome with the kineticRouter Connect extension.'}
        helper={<>{browserSignInDetail(auth) && <>{browserSignInDetail(auth)} · </>}<span className={chrome.online ? undefined : 'pd-text-warning'}>{chrome.text}</span></>} />;
    }
    return <Fact label="Sign-in" action={connect} value={keptInChrome(auth) ? 'Kept in Chrome' : 'Browser sign-in'} title={auth.connectedAt ? `Connected ${dateTime(auth.connectedAt)}` : undefined}
      helper={browserSignInDetail(auth) || 'Connected'} />;
  }
  const edit = <button className="pd-fact-edit" onClick={onEdit}><Pencil size={12} /> Change</button>;
  return <Fact label="Sign-in" action={edit} value={auth.method === 'password' ? 'Password' : 'Access token'}
    helper={<span className="mono">{auth.method === 'password' ? auth.login : `${auth.userId ? `User ${auth.userId} · ` : ''}${auth.tokenHint}`}</span>} />;
}

/** The sign-in line under the platform in the provider list. The full text is on hover. */
export function SignInLine({ upstream }: { upstream: Upstream }) {
  const { auth } = upstream;
  if (auth.method === 'browser_session') {
    if (auth.state === 'needs_connect') {
      const problem = connectProblem(auth);
      return <small className="pd-block pd-clip pd-text-danger" title={problem.reason}>{problem.title}</small>;
    }
    const text = browserSignInText(auth);
    const offline = chromeState(auth)?.online === false;
    return <small className={`pd-block pd-clip ${offline ? 'pd-text-warning' : 'pd-muted'}`} title={text}>{text}</small>;
  }
  return <small className="pd-muted pd-block pd-clip" title={auth.method === 'password' ? auth.login : undefined}>{auth.method === 'password' ? auth.login : `Token ${auth.tokenHint}`}</small>;
}
