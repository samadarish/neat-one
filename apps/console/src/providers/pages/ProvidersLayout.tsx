import { Suspense, useEffect } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Eye, FlaskConical, RefreshCw, ShieldAlert } from 'lucide-react';
import { RouteBoundary } from '../../components/PortalShell';
import type { UpstreamsMeta } from '@kineticrouter/portal-contract/upstreams';
import { Button, EmptyState, LoadingState } from '../../components/Ui';
import { useAuth } from '../../lib/auth';
import { COMPLIANCE_REQUIRED, WRITES_OFF, backgroundText, errorCode, trialText, useComplianceRequired, useRefreshOwn, useUpstreamsMeta } from '../lib/upstreams';
import './providers.css';

/**
 * The frame of /admin/providers and every page under it. The dashboard stays
 * in English in every language (translate="no" reaches every child, dialogs
 * included), says whether it runs on sample data or reads real panels with
 * changes off and what runs by itself, and clears a section's error when you move to another section
 * without reloading a working one.
 */
export function ProvidersLayout() {
  const { upstreamsEnabled } = useAuth();
  const location = useLocation();
  const meta = useUpstreamsMeta(upstreamsEnabled);
  useSearchKey();
  if (!upstreamsEnabled || meta.data?.enabled === false) {
    return <div className="pd-root" translate="no">
      <EmptyState title="The provider dashboard is switched off" description="Enable the dashboard in the server settings to view providers." />
    </div>;
  }
  return <div className="pd-root" translate="no">
    {meta.data?.mode === 'demo' && <div className="pd-demo-banner"><span className="pd-demo-pill" role="note"><FlaskConical size={14} /> Demo · sample data, no real panels are contacted</span></div>}
    {meta.data?.mode === 'live' && <div className="pd-demo-banner"><LivePill meta={meta.data} /></div>}
    <ComplianceBanner />
    <RouteBoundary resetKey={location.pathname}>
      <Suspense fallback={<LoadingState label="Loading page" />}><Outlet /></Suspense>
    </RouteBoundary>
  </div>;
}

/**
 * Live mode in a few words: real data, whether changes are sent (and the trial
 * list, when one is set), and what runs by itself. The full sentence is on
 * hover and for screen readers (12 Dec 2026: it took a whole line on every page).
 */
function LivePill({ meta }: { meta: UpstreamsMeta }) {
  const changes = meta.writes ? `Changes affect live accounts. Preview each change before applying it.${meta.trial ? ` ${trialText(meta.trial)}` : ''}` : WRITES_OFF;
  const full = `Live · real data. ${changes} ${backgroundText(meta)}`;
  const words = [
    'Live',
    meta.writes ? (meta.trial ? 'Trial writes' : 'Writes enabled') : 'Read only',
    !meta.background ? 'Manual sync' : meta.backgroundOwn ? 'Providers 30 min · Traffic 1 min' : 'Sync every 30 min',
  ];
  return <span className="pd-live-pill" role="note" title={full}><Eye size={14} /><span aria-hidden="true">{words.join(' · ')}</span><span className="sr-only">{full}</span></span>;
}

/**
 * “/” goes to the page's search box, on every page of the dashboard that has
 * one (12 Dec 2026): not while typing, or while a dialog is open.
 */
function useSearchKey() {
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('.modal-layer')) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      const field = document.querySelector<HTMLInputElement>('.pd-root .pd-search input');
      if (!field) return;
      event.preventDefault();
      field.focus();
      field.select();
    };
    document.addEventListener('keydown', focusSearch);
    return () => document.removeEventListener('keydown', focusSearch);
  }, []);
}

/**
 * Your Sub2API refuses every admin read (423) until the administrator signed
 * in here accepts its compliance notice. Said once, above whichever page hit it.
 */
function ComplianceBanner() {
  const required = useComplianceRequired();
  const refresh = useRefreshOwn();
  if (!required) return null;
  const detail = !refresh.isError ? 'Your Sub2API answers every admin read with 423 until you accept its compliance notice there, signed in as the same administrator.'
    : errorCode(refresh.error) === COMPLIANCE_REQUIRED ? 'Your Sub2API still refuses: accept the notice there first, then read again.'
    : refresh.error.message;
  return <div className="pd-banner pd-banner-warning" role="alert">
    <ShieldAlert size={17} />
    <div><strong>Accept the compliance notice in your Sub2API, then read again</strong><span>{detail}</span></div>
    <Button variant="secondary" onClick={() => refresh.mutate()} disabled={refresh.isPending}><RefreshCw className={refresh.isPending ? 'spin' : ''} size={14} /> Read again</Button>
  </div>;
}
