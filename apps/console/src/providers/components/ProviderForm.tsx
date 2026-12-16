import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, LoaderCircle, PlugZap, XCircle } from 'lucide-react';
import { isNewApiPersonalToken, platformLabels, platforms, upstreamInputSchema, type ConnectionTest, type Platform, type Upstream, type UpstreamInput } from '@kineticrouter/portal-contract/upstreams';
import { Modal } from '../../components/Modal';
import { Segmented } from './ProviderUi';
import { TopUpsEditor, blankPurchase, draftFromFunding, fundingFromDraft, type FundingDraft } from './TopUpsEditor';
import { RoutesEditor, type RouteDraft } from './RoutesEditor';
import { guessWebsite } from '@kineticrouter/upstream-client';
import { hostLabel, normalizeAddress, originOrNull } from '../lib/addresses';
import { CONNECT_LIVE_ONLY, browserSignInDetail, connectProblem } from '../lib/connect';
import { errorCode, useDashboardMode, useSaveUpstream, useSettings, testConnection } from '../lib/upstreams';
import { balance, symbol } from '../lib/format';

/** 'browser_relay' is the form's name for a browser sign-in kept in Chrome (`{ method: 'browser_session', keptIn: 'chrome' }`). */
type Method = UpstreamInput['auth']['method'] | 'browser_relay';
/** Whether a sign-in choice is made on the panel in the browser (Connect) rather than typed here. */
const inBrowser = (method: Method) => method === 'browser_session' || method === 'browser_relay';
type Form = {
  name: string; platform: Platform; baseUrl: string; website: string; method: Method;
  login: string; password: string; userId: string; accessToken: string;
  funding: FundingDraft; notes: string;
  routes: RouteDraft[]; preferredRoute: string;
};

const blankFunding = (): FundingDraft => ({ unit: 'USD', unitsPerRawUnit: '7.3', basis: 'average', purchases: [blankPurchase('USD')] });
const blank = (): Form => ({ name: '', platform: 'newapi', baseUrl: 'https://', website: '', method: 'access_token', login: '', password: '', userId: '', accessToken: '', funding: blankFunding(), notes: '', routes: [], preferredRoute: '' });

const platformNotes: Record<Platform, string> = {
  sub2api: 'Signs in with your email and password, or with a sign-in you make in your browser when the panel has a captcha, and keeps the session refreshed. Groups, multipliers and model-plaza prices are read directly.',
  newapi: 'Signs in with an access token. Password sign-in is not built for New API, so use an access token.',
  oneapi: 'Signs in with an access token. Password sign-in is not built for One API, so use an access token. One API does not show groups or ratios to users, so both are read from your usage logs.',
};

/**
 * The sign-in choices each platform offers. Sub2API has no personal token; a
 * panel with a captcha is signed in to in the browser. New API and One API are
 * read with an access token only: password sign-in for them is not built.
 */
const methodOptions: Record<Platform, Array<{ id: Method; label: string; title?: string }>> = {
  sub2api: [
    { id: 'password', label: 'Email and password' },
    { id: 'browser_session', label: 'Sign in through your browser', title: 'For panels with a captcha or a two-step code at sign-in' },
    { id: 'browser_relay', label: 'Use my Chrome', title: 'For panels with a captcha that also tie each sign-in to one browser (session binding): the panel is read through your Chrome while it is open' },
  ],
  newapi: [{ id: 'access_token', label: 'Access token' }],
  oneapi: [{ id: 'access_token', label: 'Access token' }],
};

/** A provider saved earlier with a password on New API or One API keeps that choice visible, so the form still shows what is saved. */
const SAVED_PASSWORD = { id: 'password', label: 'Username + password' } as const;
const PASSWORD_NOT_BUILT = (platform: Platform) => `Password sign-in is not built for ${platformLabels[platform]}: syncs with it fail. Choose Access token and paste a token from the panel.`;

/** Where each panel makes the token, and what breaks it. */
const tokenHelp: Record<Platform, ReactNode> = {
  sub2api: null,
  newapi: <>
    <ul className="pd-token-help">
      <li><b>Newer New API</b> · Security → Access tokens → Create. For monitoring, select <code>profile:read</code> and <code>usage:read</code>. Set an expiry. Tokens starting with <code>nap_</code> need no user ID.</li>
      <li>For account setup or paid tests, also select <code>api_key:read</code>, <code>api_key:write</code> and <code>api_key:reveal</code> so the dashboard can manage keys.</li>
      <li><b>Older New API:</b> Personal settings → Security settings → System access token → Generate. Also copy the ID shown on that page into User ID.</li>
    </ul>
    <p className="pd-hint pd-text-warning pd-signin-note"><AlertTriangle size={13} aria-hidden="true" /> Older New API keeps one token per account: pressing Generate again on the panel replaces it, and the dashboard loses access until you paste the new one here.</p>
  </>,
  oneapi: <>
    <ul className="pd-token-help"><li>Personal settings → <b>Generate System Token</b>. No user ID is needed.</li></ul>
    <p className="pd-hint pd-text-warning pd-signin-note"><AlertTriangle size={13} aria-hidden="true" /> One API keeps one token per account: pressing Generate again on the panel replaces it, and the dashboard loses access until you paste the new one here.</p>
  </>,
};

/** Older New API tokens are sent with the user ID; a personal access token (nap_…) needs none. */
const USER_ID_NEEDED = 'Older New API tokens need the user ID shown on the same page. Tokens that start with nap_ need none.';

/**
 * Server answers that belong beside one field rather than under the form:
 * the secret was left out, or the stored one can no longer be opened (enter
 * it again), or the panel address is not one this server may contact. A
 * browser sign-in has no secret field, so its answers go under the form.
 */
const secretField = (form: Form) => form.method === 'password' ? 'auth.password' : form.method === 'access_token' ? 'auth.accessToken' : undefined;
const fieldOfCode: Record<string, (form: Form) => string | undefined> = {
  SECRET_REQUIRED: secretField,
  CREDENTIALS_UNREADABLE: secretField,
  USER_ID_REQUIRED: form => form.method === 'access_token' ? 'auth.userId' : undefined,
  ADDRESS_NOT_PUBLIC: () => 'baseUrl',
};

function fromUpstream(upstream: Upstream): Form {
  return {
    name: upstream.name, platform: upstream.platform, baseUrl: upstream.baseUrl, website: upstream.websiteAuto ? '' : upstream.website ?? '',
    method: upstream.auth.method === 'browser_session' && upstream.auth.keptIn === 'chrome' ? 'browser_relay' : upstream.auth.method,
    login: upstream.auth.method === 'password' ? upstream.auth.login : '', password: '',
    userId: upstream.auth.method === 'access_token' ? upstream.auth.userId ?? '' : '', accessToken: '',
    funding: draftFromFunding(upstream.funding), notes: upstream.notes,
    routes: upstream.routes.filter(route => !route.panel).map(route => ({ url: hostLabel(route.url), label: route.label })),
    preferredRoute: upstream.route.pinned ? upstream.route.preferred : '',
  };
}

/** What the server uses when the website is left empty: the panel's domain at its root. */
function autoWebsite(baseUrl: string): string | null {
  const guess = guessWebsite(normalizeAddress(baseUrl));
  return guess ? hostLabel(guess) : null;
}

function toInput(form: Form): unknown {
  return {
    name: form.name, platform: form.platform, baseUrl: form.baseUrl, website: form.website.trim(), notes: form.notes,
    routes: form.routes.map(route => ({ url: normalizeAddress(route.url), label: route.label.trim() })).filter(route => route.url),
    preferredRoute: form.preferredRoute || null,
    auth: form.method === 'password'
      ? { method: 'password', login: form.login, ...(form.password ? { password: form.password } : {}) }
      : form.method === 'access_token'
        ? { method: 'access_token', ...(form.userId ? { userId: form.userId } : {}), ...(form.accessToken ? { accessToken: form.accessToken } : {}) }
        : form.method === 'browser_relay' ? { method: 'browser_session', keptIn: 'chrome' } : { method: 'browser_session' },
    funding: fundingFromDraft(form.funding, form.platform),
  };
}

export function ProviderForm({ open, upstream, onClose, onSaved }: { open: boolean; upstream?: Upstream; onClose(): void; onSaved(upstream: Upstream, created: boolean): void }) {
  const [form, setForm] = useState<Form>(blank());
  /** `inline`: a server answer shown beside its field instead of under the form. */
  const [problem, setProblem] = useState<{ field?: string; message: string; inline?: boolean }>();
  const [test, setTest] = useState<ConnectionTest>();
  const save = useSaveUpstream();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const probe = useRef<AbortController | null>(null);
  const settings = useSettings();
  const { live } = useDashboardMode();
  const editing = Boolean(upstream);

  useEffect(() => {
    // The modal remains mounted between edits. Release the form on close, not on the next open.
    setForm(open && upstream ? fromUpstream(upstream) : blank());
    setProblem(undefined); setTest(undefined); setTesting(false);
    return () => { probe.current?.abort(); };
  }, [open, upstream?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    probe.current?.abort();
    setTesting(false);
    setForm(current => {
      const next = { ...current, [key]: value };
      // Credentials typed for one destination must not travel to another.
      if (next.platform !== current.platform || next.method !== current.method ||
        (key === 'baseUrl' && originOrNull(next.baseUrl) !== originOrNull(current.baseUrl))) {
        next.accessToken = '';
        next.password = '';
      }
      // Keep a sign-in choice the new platform offers.
      if (key === 'platform' && !methodOptions[next.platform].some(option => option.id === next.method)) next.method = methodOptions[next.platform][0]!.id;
      return next;
    });
    setProblem(undefined); setTest(undefined);
  };

  const parse = (): UpstreamInput | undefined => {
    const result = upstreamInputSchema.safeParse(toInput(form));
    if (!result.success) {
      const issue = result.error.issues[0]!;
      const field = issue.path.join('.');
      setProblem({ field, message: field.startsWith('funding.purchases.') ? 'Each top-up needs what you paid and the balance it bought.' : issue.message });
      return undefined;
    }
    // A token typed here can be checked now; a saved one left in place is checked by the server (USER_ID_REQUIRED).
    const auth = result.data.auth;
    if (result.data.platform === 'newapi' && auth.method === 'access_token' && auth.accessToken && !auth.userId && !isNewApiPersonalToken(auth.accessToken)) {
      setProblem({ field: 'auth.userId', message: USER_ID_NEEDED, inline: true });
      return undefined;
    }
    return result.data;
  };

  /** The field a failed save or test belongs beside, when the server's answer names one. */
  const fieldOf = (error: unknown) => {
    const code = errorCode(error);
    return code && fieldOfCode[code] ? fieldOfCode[code](form) : undefined;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || testing) return;
    const input = parse();
    if (!input) return;
    setSaving(true);
    try {
      const saved = await save(input, upstream?.id);
      onSaved(saved, !editing);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The provider could not be saved.';
      const field = fieldOf(error);
      setProblem(field ? { field, message, inline: true } : { message });
    } finally { setSaving(false); }
  };

  const runTest = async () => {
    if (saving || testing) return;
    const input = parse();
    if (!input) return;
    const controller = new AbortController();
    probe.current = controller;
    setTest(undefined);
    setTesting(true);
    try {
      const result = await testConnection(input, upstream?.id, controller.signal);
      if (!controller.signal.aborted) setTest(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : 'The test could not run.';
      const field = fieldOf(error);
      if (field) setProblem({ field, message, inline: true });
      else setTest({ ok: false, message });
    } finally {
      if (probe.current === controller) { probe.current = null; setTesting(false); }
    }
  };

  const usdPerCny = settings.data?.usdPerCny ?? 7.1;
  const invalid = (field: string) => problem?.field === field || problem?.field?.startsWith(`${field}.`) ? 'pd-invalid' : '';
  /** A server answer about this field, right under it. */
  const fieldError = (field: string) => problem?.inline && problem.field === field ? <small className="pd-field-error" role="alert">{problem.message}</small> : null;
  // A browser sign-in is kept only for the panel address it was made on.
  // Kept in Chrome or handed to the server: switching between the two means connecting again.
  const savedSession = editing && upstream?.auth.method === 'browser_session' && (upstream.auth.keptIn === 'chrome') === (form.method === 'browser_relay') ? upstream.auth : undefined;
  const sameOrigin = Boolean(upstream) && originOrNull(form.baseUrl) === originOrNull(upstream!.baseUrl);
  const keepSecret = sameOrigin && upstream?.platform === form.platform && upstream.auth.method === form.method;
  const nothingToTest = inBrowser(form.method) && !(savedSession?.state === 'connected' && sameOrigin);
  const personalToken = isNewApiPersonalToken(form.accessToken);
  const savedPassword = editing && upstream?.auth.method === 'password' && form.platform !== 'sub2api';
  const methods = savedPassword ? [...methodOptions[form.platform], SAVED_PASSWORD] : methodOptions[form.platform];

  return <Modal open={open} wide title={editing ? `Edit ${upstream!.name}` : 'Add a provider'} description="Check the panel address before signing in. Use a read-only token for monitoring when available." onClose={onClose} dismissDisabled={saving}
    footer={<>
      <button type="button" className="button button-secondary pd-footer-start" onClick={runTest} disabled={saving || testing || nothingToTest} title={nothingToTest ? 'There is no sign-in to test yet: save, then press Connect.' : undefined}>{testing ? <LoaderCircle className="spin" size={15} /> : <PlugZap size={15} />} Test connection</button>
      <button type="button" className="button button-secondary" onClick={onClose} disabled={saving}>Cancel</button>
      <button type="submit" form="provider-form" className="button button-primary" disabled={saving || testing}>{saving ? 'Saving…' : editing ? 'Save changes' : inBrowser(form.method) ? (live ? 'Add, then connect' : 'Add') : 'Add and sync'}</button>
    </>}>
    <form id="provider-form" className="pd-form" onSubmit={submit} noValidate>
      <fieldset className="pd-platforms" disabled={editing}>
        <legend>Platform{editing && <small> · fixed once added</small>}</legend>
        {platforms.map(platform => <label key={platform} className={`pd-platform-option${form.platform === platform ? ' active' : ''}`}>
          <input type="radio" name="platform" value={platform} checked={form.platform === platform} onChange={() => set('platform', platform)} />
          <strong>{platformLabels[platform]}</strong>
          <small>{platform === 'sub2api' ? 'Password or browser sign-in' : 'Access token'}</small>
        </label>)}
      </fieldset>
      <p className="pd-hint">{platformNotes[form.platform]}</p>

      <div className="form-grid">
        <label className="field"><span>Name</span><input className={`field-input ${invalid('name')}`} value={form.name} onChange={event => set('name', event.target.value)} placeholder="Lumen API" maxLength={80} /></label>
        <label className="field"><span>Panel address</span><input className={`field-input mono ${invalid('baseUrl')}`} value={form.baseUrl} onChange={event => set('baseUrl', event.target.value)} placeholder="https://panel.example.com" inputMode="url" spellCheck={false} />
          {live && <small className="field-hint">A public HTTPS address. This server does not contact local or private network addresses.</small>}
          {fieldError('baseUrl')}</label>
        <label className="field pd-field-wide"><span>Main website <small className="pd-muted">optional, for its icon</small></span><input className={`field-input mono ${invalid('website')}`} value={form.website} onChange={event => set('website', event.target.value)} placeholder={autoWebsite(form.baseUrl) ? `${autoWebsite(form.baseUrl)} (guessed from the panel address)` : 'https://provider.example.com'} inputMode="url" spellCheck={false} /></label>
      </div>
      <div className="pd-form-section">
        <div className="pd-form-section-head"><strong>API addresses</strong><span className="pd-muted">Where your Sub2API sends requests. Add every address this provider gives you; the fastest one is used.</span></div>
        <RoutesEditor baseUrl={form.baseUrl} routes={form.routes} preferred={form.preferredRoute} invalid={invalid}
          onRoutes={routes => set('routes', routes)} onPreferred={url => set('preferredRoute', url)}
          saved={upstream?.routes.map(route => route.test).filter((test): test is NonNullable<typeof test> => Boolean(test))} />
      </div>


      <div className="pd-form-section">
        <div className="pd-form-section-head">
          <strong>Sign-in</strong>
          <Segmented label="Sign-in method" value={form.method} onChange={value => set('method', value)} options={methods} />
        </div>
        {form.method === 'password' ? <div className="form-grid">
          <label className="field"><span>{form.platform === 'sub2api' ? 'Email' : 'Username'}</span><input className={`field-input ${invalid('auth.login')}`} value={form.login} onChange={event => set('login', event.target.value)} autoComplete="off" spellCheck={false} /></label>
          <label className="field"><span>Password</span><input className={`field-input ${invalid('auth.password')}`} type="password" value={form.password} onChange={event => set('password', event.target.value)} autoComplete="new-password" placeholder={keepSecret ? 'Leave empty to keep the saved password' : ''} />{fieldError('auth.password')}</label>
          {form.platform !== 'sub2api' && <p className="pd-hint pd-text-warning pd-span-2 pd-signin-note"><AlertTriangle size={13} aria-hidden="true" /> {PASSWORD_NOT_BUILT(form.platform)}</p>}
          {form.platform === 'sub2api' && <p className="pd-hint pd-span-2">If the panel shows a captcha or asks for a two-step code when you sign in, choose <b>Sign in through your browser</b> instead.</p>}
        </div> : form.method === 'access_token' ? <div className="form-grid">
          {form.platform === 'newapi' && <label className="field"><span>User ID <small className="pd-muted">{personalToken ? 'not needed for a nap_ token' : 'for older tokens'}</small></span><input className={`field-input mono ${invalid('auth.userId')}`} value={form.userId} onChange={event => set('userId', event.target.value.replace(/\D/g, ''))} inputMode="numeric" placeholder={personalToken ? 'Not needed' : '1842'} />{fieldError('auth.userId')}</label>}
          <label className={`field${form.platform === 'newapi' ? '' : ' pd-span-2'}`}><span>Access token</span><input className={`field-input mono ${invalid('auth.accessToken')}`} type="password" value={form.accessToken} onChange={event => set('accessToken', event.target.value)} autoComplete="off" spellCheck={false} placeholder={keepSecret ? 'Leave empty to keep the saved token' : form.platform === 'newapi' ? 'nap_…' : ''} />{fieldError('auth.accessToken')}</label>
          <div className="pd-span-2 pd-token-place">{tokenHelp[form.platform]}</div>
        </div> : form.method === 'browser_relay' ? <div className="pd-connect">
          <p className="pd-hint">For panels with a captcha that also tie each sign-in to one browser (session binding), so a sign-in cannot be handed to the server. The sign-in stays in your Chrome, and kineticRouter reads the panel through it.</p>
          <ol className="pd-connect-steps">
            <li><strong>{editing ? 'Save' : 'Add this provider'}, then press Connect.</strong></li>
            <li><strong>Sign in on the panel’s own page in Chrome,</strong><span>captcha included. It opens in a new tab. Close other tabs of this panel first.</span></li>
            <li><strong>Click the kineticRouter button in the toolbar, press Send, and choose Allow when Chrome asks.</strong><span>That lets the extension reach this one panel from your Chrome.</span></li>
          </ol>
          <p className="pd-hint pd-text-warning pd-signin-note"><AlertTriangle size={13} aria-hidden="true" /> Works only while Chrome is open on this computer. When it is closed, syncs and tests of this provider wait, and run once Chrome is back.</p>
          {savedSession && sameOrigin && <p className="pd-hint">{savedSession.state === 'connected'
            ? `Connected${browserSignInDetail(savedSession) ? `: ${browserSignInDetail(savedSession)}` : ''}. Saving keeps this sign-in.`
            : `${connectProblem(savedSession).title}: ${connectProblem(savedSession).reason}`}</p>}
          {savedSession && !sameOrigin && <p className="pd-hint pd-text-warning">The panel address changed. Reconnect after saving.</p>}
          {!live && <p className="pd-hint">{CONNECT_LIVE_ONLY} This demo shows sample data and contacts no panel.</p>}
        </div> : <div className="pd-connect">
          <p className="pd-hint">For CAPTCHA or two-step verification, sign in directly on the provider’s panel.</p>
          <ol className="pd-connect-steps">
            <li><strong>{editing ? 'Save' : 'Add this provider'}, then press Connect.</strong></li>
            <li><strong>Sign in on the panel’s own page in Chrome or Brave,</strong><span>captcha included. It opens in a new tab.</span></li>
            <li><strong>Click the kineticRouter button in the toolbar and press Send.</strong><span>The server keeps that sign-in alive from then on. The kineticRouter Connect extension is installed once; Connect says how.</span></li>
          </ol>
          {savedSession && sameOrigin && <p className="pd-hint">{savedSession.state === 'connected'
            ? `Connected${browserSignInDetail(savedSession) ? `: ${browserSignInDetail(savedSession)}` : ''}. Saving keeps this sign-in.`
            : `${connectProblem(savedSession).title}: ${connectProblem(savedSession).reason}`}</p>}
          {savedSession && !sameOrigin && <p className="pd-hint pd-text-warning">The panel address changed. Reconnect after saving.</p>}
          {!live && <p className="pd-hint">{CONNECT_LIVE_ONLY} This demo shows sample data and contacts no panel.</p>}
        </div>}
      </div>

      <div className="pd-form-section">
        <div className="pd-form-section-head"><strong>Top-ups</strong><span className="pd-muted">Top-ups convert provider balances and listed prices to your cost in USD.</span></div>
        <TopUpsEditor value={form.funding} onChange={funding => set('funding', funding)} platform={form.platform} usdPerCny={usdPerCny} invalid={Boolean(problem?.field?.startsWith('funding'))}
          panelRate={test?.display?.unit === 'CNY' ? test.display.unitsPerRawUnit : undefined} />
      </div>

      <label className="field"><span>Notes</span><textarea className="field-textarea" rows={2} value={form.notes} onChange={event => set('notes', event.target.value)} maxLength={500} placeholder="Contract terms, contact, invoicing…" /></label>

      {test && <div className={`pd-test ${test.ok ? 'ok' : 'failed'}`} role="status">
        {test.ok ? <CheckCircle2 size={17} /> : <XCircle size={17} />}
        <div>
          <strong>{test.message}</strong>
          {test.ok && <span>{[test.platformVersion && `${platformLabels[form.platform]} ${test.platformVersion}`, test.account, test.balanceRaw !== undefined && `Balance ${balance(test.balanceRaw * (test.display?.unitsPerRawUnit ?? 1), test.display?.unit ?? form.funding.unit)}`, test.groupsVisible !== undefined && `${test.groupsVisible} group${test.groupsVisible === 1 ? '' : 's'} visible`].filter(Boolean).join(' · ')}</span>}
          {test.display?.unit === 'CNY' && <span>This panel shows money in ¥, at ¥{test.display.unitsPerRawUnit} per internal $1.</span>}
          {test.topUpHint && <span>The panel’s own top-up price: ¥{test.topUpHint.paid.amount} buys {symbol(test.display?.unit ?? 'USD')}{test.topUpHint.received}{test.topUpHint.paid.amount === 7.3 ? ' (New API’s default, so likely no discount)' : ''}. <button type="button" className="pd-link" onClick={() => {
            const hint = test.topUpHint!, display = test.display;
            setForm(current => ({ ...current, funding: {
              ...current.funding, unit: display?.unit ?? current.funding.unit, unitsPerRawUnit: String(display?.unitsPerRawUnit ?? current.funding.unitsPerRawUnit),
              purchases: [...current.funding.purchases.filter(row => row.paidAmount || row.received), { paidAmount: String(hint.paid.amount), paidCurrency: hint.paid.currency, received: String(hint.received), at: new Date().toISOString().slice(0, 10), note: 'Panel list price' }],
            } }));
          }}>Add it as a top-up</button></span>}
        </div>
      </div>}
      {problem && !problem.inline && <p className="pd-form-error" role="alert">{problem.message}</p>}
      {!editing && !live && !inBrowser(form.method) && <p className="pd-hint">Demo: any address works and syncs sample data for the platform. A host starting with <code>fail.</code>, or the password <code>wrong</code>, shows a failed test.</p>}
    </form>
  </Modal>;
}
