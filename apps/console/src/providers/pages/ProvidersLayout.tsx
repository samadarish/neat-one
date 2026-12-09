import { Suspense } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Eye, FlaskConical, RefreshCw, ShieldAlert } from 'lucide-react';
import { RouteBoundary } from '../../components/PortalShell';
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
  if (!upstreamsEnabled || meta.data?.enabled === false) {
    return <div className="pd-root" translate="no">
      <EmptyState title="The provider dashboard is switched off" description="This server does not have the provider dashboard turned on, so there is nothing to show here." />
    </div>;
  }
  return <div className="pd-root" translate="no">
    {meta.data?.mode === 'demo' && <div className="pd-demo-banner"><span className="pd-demo-pill" role="note"><FlaskConical size={14} /> Demo · sample data, no real panels are contacted</span></div>}
    {meta.data?.mode === 'live' && <div className="pd-demo-banner"><span className="pd-live-pill" role="note"><Eye size={14} /> Live · real data. {meta.data.writes ? `Changes are sent for real, each previewed first and logged.${meta.data.trial ? ` ${trialText(meta.data.trial)}` : ''}` : WRITES_OFF} {backgroundText(meta.data)}</span></div>}
    <ComplianceBanner />
    <RouteBoundary resetKey={location.pathname}>
      <Suspense fallback={<LoadingState label="Loading page" />}><Outlet /></Suspense>
    </RouteBoundary>
  </div>;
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
