import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CircleHelp, Plus, Settings2 } from 'lucide-react';
import type { Upstream } from '@kineticrouter/portal-contract/upstreams';
import { Button, PageHeader } from '../../components/Ui';
import { ProviderForm } from '../components/ProviderForm';
import { SettingsModal } from '../components/SettingsModal';
import { ConnectModal } from '../components/ConnectModal';
import { Toast, useNotice } from '../components/Toast';
import { CONNECT_LIVE_ONLY, needsConnect } from '../lib/connect';
import { useDashboardMode } from '../lib/upstreams';
import { useDashboardTitle } from '../lib/page-name';
import { SectionTabs, sectionOf, type View } from './sections';
import { ChangeLogSection } from './ChangeLogPage';
import { Overview } from './OverviewPage';
import { ProviderList } from './ProviderListPage';
import { ChangesSection, Compare } from './PricesPage';
import { AccountsSection, GroupsSection } from './MarginsPage';
import { HealthSection } from './HealthPage';
import { ErrorsSection } from './ErrorsPage';
import './providers.css';

/** The browser tab's name for each view; the Overview and the list keep the console's own, "Providers". */
const viewNames: Partial<Record<View, string>> = { compare: 'Compare prices', changes: 'Price changes', margins: 'My groups', accounts: 'Upstream accounts', log: 'Change log', health: 'Model health', errors: 'Errors' };

/**
 * The frame every section shares: what this section is for, the two things
 * you can do from anywhere (add a provider, change settings), and the tabs.
 */
export function ProvidersPage({ view }: { view: View }) {
  const [form, setForm] = useState<{ open: boolean; upstream?: Upstream }>({ open: false });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [connecting, setConnecting] = useState<Upstream>();
  const { notice, notify: flash, clear } = useNotice();
  const navigate = useNavigate();
  const { live } = useDashboardMode();
  useDashboardTitle(viewNames[view]);

  return <div className="pd-page">
    <PageHeader title="Providers" description={sectionOf(view).about}
      action={<div className="page-header-actions pd-actions">
        <Link className="button button-ghost" to="/admin/providers?guide=1" title="Show the four steps this dashboard follows"><CircleHelp size={15} /> How it works</Link>
        <Button variant="secondary" onClick={() => setSettingsOpen(true)} title="Credit price, blend, exchange rate and model names"><Settings2 size={15} /> Settings</Button>
        <Button onClick={() => setForm({ open: true })}><Plus size={15} /> Add provider</Button>
      </div>} />
    <SectionTabs view={view} />
    {view === 'overview' && <Overview />}
    {view === 'list' && <ProviderList onAdd={() => setForm({ open: true })} onEdit={upstream => setForm({ open: true, upstream })} onConnect={setConnecting} onNotice={flash} />}
    {view === 'compare' && <Compare onNotice={flash} />}
    {view === 'changes' && <ChangesSection />}
    {view === 'margins' && <GroupsSection onNotice={flash} />}
    {view === 'accounts' && <AccountsSection onNotice={flash} />}
    {view === 'log' && <ChangeLogSection onNotice={flash} />}
    {view === 'health' && <HealthSection />}
    {view === 'errors' && <ErrorsSection />}
    <ProviderForm open={form.open} upstream={form.upstream} onClose={() => setForm({ open: false })} onSaved={(upstream, created) => {
      setForm({ open: false });
      // A provider that signs in through the browser has nothing to sync until it is connected: Connect comes next (live mode only).
      const connect = live && needsConnect(upstream);
      if (created) {
        flash(connect ? `${upstream.name} added. Connect its sign-in next.`
          : needsConnect(upstream) ? `${upstream.name} added. ${CONNECT_LIVE_ONLY} This demo reads nothing for it.`
          : `${upstream.name} added. Syncing its groups and prices…`);
        navigate(`/admin/providers/${upstream.id}?new=1${connect ? '&connect=1' : ''}`);
      } else {
        flash(connect ? `${upstream.name} saved. Connect its sign-in next.` : `${upstream.name} saved.`);
        if (connect) setConnecting(upstream);
      }
    }} />
    <ConnectModal upstream={connecting} onClose={() => setConnecting(undefined)} onConnected={(upstream, account) => flash(`${upstream.name} connected${account ? ` as ${account}` : ''}. Its groups and prices are being read now.`)} />
    <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    <Toast notice={notice} notify={flash} onClose={clear} />
  </div>;
}
