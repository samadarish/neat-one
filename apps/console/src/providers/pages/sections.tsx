import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Activity, Layers, LayoutDashboard, Scale, Server, type LucideIcon } from 'lucide-react';
import { SubNav } from '../components/Layout';
import { useSummary } from '../lib/upstreams';

/**
 * The dashboard in the order the work goes: see what needs you, add and judge
 * providers, compare their prices, choose who serves each of your models, then
 * watch it run. Each section owns its facts; the others only link to them.
 */
export type View = 'overview' | 'list' | 'compare' | 'changes' | 'margins' | 'accounts' | 'log' | 'health' | 'errors';
export type SectionId = 'overview' | 'providers' | 'prices' | 'groups' | 'health';

export const sections: Array<{ id: SectionId; label: string; to: string; icon: LucideIcon; views: View[]; about: string }> = [
  { id: 'overview', label: 'Overview', to: '/admin/providers', icon: LayoutDashboard, views: ['overview'], about: 'What needs you today, and what you earned this week.' },
  { id: 'providers', label: 'Providers', to: '/admin/providers/list', icon: Server, views: ['list'], about: 'The panels you buy from. Open one for its groups, prices, health and API addresses.' },
  { id: 'prices', label: 'Prices', to: '/admin/providers/compare', icon: Scale, views: ['compare', 'changes'], about: 'What every provider really charges for each model, and when they change it.' },
  { id: 'groups', label: 'My groups', to: '/admin/providers/margins', icon: Layers, views: ['margins', 'accounts', 'log'], about: 'Your Sub2API: what each model earns, what it costs, which providers serve it, and what this dashboard changed there.' },
  { id: 'health', label: 'Health', to: '/admin/providers/health', icon: Activity, views: ['health', 'errors'], about: 'Whether each model at each provider is working, from your own traffic and the providers’ logs.' },
];

export const sectionOf = (view: View) => sections.find(section => section.views.includes(view))!;

/**
 * The five sections as tabs, with the few counts worth seeing from anywhere.
 * The counts come from one small reply (useSummary), so a page loads only the
 * reports it shows.
 */
export function SectionTabs({ view }: { view: View }) {
  const active = sectionOf(view).id;
  const summary = useSummary().data;
  const urgent = summary?.urgent?.length ?? 0;
  const statuses = summary?.health;
  const dot = statuses?.down ? 'danger' : statuses?.degraded ? 'warning' : undefined;
  return <nav className="pd-tabs pd-section-tabs" aria-label="Provider dashboard sections">
    {sections.map(({ id, label, to, icon: Icon }) => <Link key={id} to={to} className={`pd-tab${id === active ? ' active' : ''}`} aria-current={id === active ? 'page' : undefined}>
      <Icon size={15} strokeWidth={1.9} />{label}
      {id === 'overview' && urgent > 0 && <span className="pd-tab-count danger" title={`${urgent} to fix now`}>{urgent}</span>}
      {id === 'providers' && summary && <span className="pd-tab-count">{summary.providers}</span>}
      {id === 'health' && dot && <span className={`pd-tab-dot ${dot}`} title={dot === 'danger' ? `${statuses!.down} down` : `${statuses!.degraded} degraded`} />}
    </Link>)}
  </nav>;
}

/**
 * The first row of a section: its views on the left, what scopes the whole
 * view (a time window, a re-read) on the right.
 */
export function SectionBar({ view, children }: { view: View; children?: ReactNode }) {
  const section = sectionOf(view);
  const summary = useSummary().data;
  const own = summary?.own;
  const urgent = summary?.urgentErrors ?? 0;
  // A change that stopped part-way, is not known, or whose undo stopped: the change log's count turns red.
  const unfinished = summary?.changeLog.unfinished ?? 0;
  const items = section.id === 'prices' ? [
    { to: '/admin/providers/compare', label: 'Compare prices', active: view === 'compare' },
    { to: '/admin/providers/changes', label: 'Price changes', active: view === 'changes', count: summary?.priceChanges },
  ] : section.id === 'groups' ? [
    { to: '/admin/providers/margins', label: 'Groups', active: view === 'margins', count: own?.groups },
    { to: '/admin/providers/accounts', label: 'Upstream accounts', active: view === 'accounts', count: own?.accounts, tone: own?.needGroup ? 'warning' as const : undefined },
    { to: '/admin/providers/log', label: 'Change log', active: view === 'log', count: summary?.changeLog.total, tone: unfinished ? 'danger' as const : undefined },
  ] : section.id === 'health' ? [
    { to: '/admin/providers/health', label: 'Model health', active: view === 'health' },
    { to: '/admin/providers/errors', label: 'Errors', active: view === 'errors', count: urgent || undefined, tone: urgent ? 'danger' as const : undefined },
  ] : [];
  if (!items.length && !children) return null;
  return <div className="pd-section-bar">
    {items.length > 0 && <SubNav label={`${section.label} views`} items={items} />}
    {children && <div className="pd-section-bar-end">{children}</div>}
  </div>;
}
