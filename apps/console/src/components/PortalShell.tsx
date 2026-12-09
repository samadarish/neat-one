import { Component, Suspense, type ReactNode, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity, BookOpen, ChevronDown, ChevronRight, CircleGauge, CreditCard, ExternalLink, Gift,
  KeyRound, LogOut, Menu, Moon, PanelLeftClose, PanelLeftOpen, PanelsTopLeft,
  Settings, Sun, UserRound, X, ChartNoAxesCombined, MessageSquare, Globe, Network,
} from 'lucide-react';
import { Brand } from './Brand';
import { ErrorState, LoadingState } from './Ui';
import { SupportNavLink } from './SupportNavLink';
import { useAuth } from '../lib/auth';
import { publicSiteHref } from '../lib/public-site';
import { useTheme } from '../lib/theme';
import { useSupport } from '../lib/support-context';
import { usePlaygroundIntroduction } from '../lib/playground-introduction-context';
import { LanguageSelector, usePresence, useSlidingIndicator } from '@kineticrouter/brand-ui';
import './playground-introduction.css';

const nav = [
  { to: '/dashboard', label: 'Dashboard', icon: CircleGauge },
  { to: '/api-keys', label: 'API Keys', icon: KeyRound },
  { to: '/playground', label: 'Playground', icon: MessageSquare },
  { to: '/usage', label: 'Usage', icon: Activity },
  { to: '/status', label: 'Channel Status', icon: PanelsTopLeft },
  { to: '/subscriptions', label: 'My Subscriptions', icon: CreditCard },
  { to: '/redeem', label: 'Redeem', icon: Gift },
  { to: '/profile', label: 'Profile', icon: UserRound },
  { to: '/analytics', label: 'Analytics', icon: ChartNoAxesCombined },
  { to: '/admin/metrics', label: 'Metrics', icon: CircleGauge },
  { to: '/admin/providers', label: 'Providers', icon: Network },
  { to: '/admin/playground', label: 'Model settings', icon: Settings },
  { to: '/admin/playground/chats', label: 'Playground chats', icon: MessageSquare },
  { to: '/admin/website', label: 'Website settings', icon: Globe },
];

const SIDEBAR_STORAGE_KEY = 'kineticrouter-sidebar-collapsed';

export function PortalShell() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string>();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarPreference);
  const { user, capabilities, logout, playgroundEnabled, upstreamsEnabled } = useAuth();
  const { highlight: highlightPlayground } = usePlaygroundIntroduction();
  const { theme, toggle } = useTheme();
  const support = useSupport();
  const supportHref = user?.role === 'admin' && user.status === 'active' ? '/admin/support' : '/support';
  const navigate = useNavigate();
  const location = useLocation();
  const sidebarRef = useRef<HTMLElement>(null);
  const accountRef = useRef<HTMLDivElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLButtonElement>(null);
  const sidebarNavRef = useRef<HTMLElement>(null);
  const topnavRef = useRef<HTMLElement>(null);
  const accountMenu = usePresence(accountOpen, accountMenuRef);
  const scrim = usePresence(menuOpen, scrimRef);
  // The active page is marked by one highlight that glides between links.
  useSlidingIndicator(sidebarNavRef, '.nav-link.active');
  useSlidingIndicator(topnavRef, '.console-topnav-link.active');
  // While the sidebar changes width the highlight follows it exactly instead of easing behind.
  const [sidebarMoving, setSidebarMoving] = useState(false);
  useEffect(() => {
    if (!sidebarMoving) return;
    const timer = window.setTimeout(() => setSidebarMoving(false), 320);
    return () => window.clearTimeout(timer);
  }, [sidebarMoving, sidebarCollapsed]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMenuOpen(false); setAccountOpen(false); }
    };
    const pointerdown = (event: PointerEvent) => {
      if (accountOpen && event.target instanceof Node && !accountRef.current?.contains(event.target)) setAccountOpen(false);
    };
    window.addEventListener('keydown', keydown);
    window.addEventListener('pointerdown', pointerdown);
    return () => { window.removeEventListener('keydown', keydown); window.removeEventListener('pointerdown', pointerdown); };
  }, [accountOpen]);

  useEffect(() => {
    if (!menuOpen) { document.body.style.overflow = ''; return; }
    document.body.style.overflow = 'hidden';
    const frame = requestAnimationFrame(() => sidebarRef.current?.querySelector<HTMLElement>('.sidebar-close')?.focus());
    return () => { cancelAnimationFrame(frame); document.body.style.overflow = ''; };
  }, [menuOpen]);

  useEffect(() => {
    try { window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarCollapsed)); } catch { /* Storage can be disabled. */ }
  }, [sidebarCollapsed]);

  async function signOut() {
    setSigningOut(true);
    setSignOutError(undefined);
    try {
      await logout();
      navigate('/sign-in', { replace: true });
    } catch (error) {
      window.dispatchEvent(new CustomEvent('portal:sign-out-failed'));
      setSignOutError(error instanceof Error ? error.message : 'Unable to sign out. Please try again.');
      setSigningOut(false);
    }
  }

  const accountName = user?.username || user?.email || 'kineticRouter user';
  const initials = accountName.slice(0, 1).toUpperCase();
  // Shown under the name in the sidebar, unless the name already is the email.
  const accountEmail = user?.email && user.email !== accountName ? user.email : undefined;
  const visibleNav = nav.filter((item) => {
    if (item.to === '/playground') return playgroundEnabled;
    if (item.to === '/admin/providers') return upstreamsEnabled && user?.role === 'admin' && user.status === 'active';
    if (item.to === '/analytics' || item.to.startsWith('/admin/')) return user?.role === 'admin' && user.status === 'active';
    if (item.to === '/status') return capabilities?.channelMonitor !== false;
    if (item.to === '/redeem') return user?.runMode !== 'simple';
    if (item.to === '/subscriptions') return capabilities?.subscriptions !== false && user?.runMode !== 'simple';
    return true;
  });
  const consoleLinks = [
    { id: 'home', label: 'Home', href: '/dashboard' },
    ...(playgroundEnabled ? [{ id: 'playground', label: 'Playground', href: '/playground' }] : []),
    { id: 'docs', label: 'Docs', href: publicSiteHref('/docs'), external: true },
  ];

  return <div className={`portal-frame ${sidebarCollapsed ? 'portal-frame-collapsed' : ''}${location.pathname === '/playground' ? ' portal-frame-playground' : ''}`} data-sidebar-moving={sidebarMoving || undefined}>
    <aside id="portal-navigation" ref={sidebarRef} className={`sidebar ${menuOpen ? 'sidebar-open' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <div className="sidebar-brand">
        <a className="sidebar-home-link" href={publicSiteHref('/')} aria-label="Go to kineticRouter homepage">
          <Brand decorative className="sidebar-wordmark" />
          <span className="brand-mark sidebar-brand-mark" aria-hidden="true" />
        </a>
        <button aria-label="Close menu" className="icon-button sidebar-close" onClick={() => setMenuOpen(false)}><X size={19} /></button>
      </div>

      <button className="personal-account" onClick={() => navigate('/profile')} title={sidebarCollapsed ? 'Personal Account' : undefined}>
        <span className="personal-account-avatar" translate="no" aria-hidden="true">{initials}</span>
        <span className="personal-account-copy">
          <strong translate="no">{accountName}</strong>
          {accountEmail ? <small translate="no">{accountEmail}</small> : <small>Personal Account</small>}
        </span>
        <ChevronRight className="personal-account-chevron" size={15} aria-hidden="true" />
      </button>

      <nav ref={sidebarNavRef} className="sidebar-nav" aria-label="Customer portal">
        <span className="nav-eyebrow">Workspace</span>
        {visibleNav.map(({ to, label, icon: Icon }) => <NavLink
          key={to}
          to={to}
          end={to === '/admin/playground'}
          title={sidebarCollapsed ? label : undefined}
          aria-label={sidebarCollapsed ? label : undefined}
          onClick={() => setMenuOpen(false)}
          className={({ isActive }) => ['nav-link', isActive && 'active', to === '/playground' && highlightPlayground && 'playground-introduction-highlight'].filter(Boolean).join(' ')}
        ><Icon size={17} strokeWidth={1.9} /><span>{label}</span></NavLink>)}
      </nav>

      <div className="sidebar-bottom">
        <a className="nav-link" href={publicSiteHref('/docs')} target="_blank" rel="noreferrer" title={sidebarCollapsed ? 'Documentation' : undefined}><BookOpen size={17} /><span>Documentation</span><ExternalLink className="nav-link-external" size={13} aria-hidden="true" /></a>
        <button className="nav-link theme-nav" onClick={toggle} title={sidebarCollapsed ? (theme === 'dark' ? 'Light mode' : 'Dark mode') : undefined}>{theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}<span>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span></button>
      </div>
    </aside>
    {scrim.present && <button ref={scrimRef} className="sidebar-scrim" aria-label="Close navigation" data-closing={scrim.closing || undefined} tabIndex={scrim.closing ? -1 : undefined} onClick={() => setMenuOpen(false)} />}

    <section className="portal-main">
      <header className="topbar">
        <button className="icon-button menu-button" aria-label="Open menu" aria-controls="portal-navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><Menu size={20} /></button>
        <a className="mobile-brand" href={publicSiteHref('/')} aria-label="Go to kineticRouter homepage">
          <Brand variant="header" decorative />
        </a>
        <button
          aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-controls="portal-navigation"
          aria-expanded={!sidebarCollapsed}
          className="icon-button sidebar-toggle"
          onClick={() => { setSidebarMoving(true); setSidebarCollapsed((value) => !value); }}
          title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >{sidebarCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}</button>
        <span className="topbar-divider" aria-hidden="true" />
        <nav ref={topnavRef} className="console-topnav" aria-label="Console links">
          {consoleLinks.map((item) => isPortalRoute(item.href)
            ? <NavLink key={item.id} to={item.href} className={({ isActive }) => ['console-topnav-link', isActive && 'active', item.id === 'playground' && highlightPlayground && 'playground-introduction-highlight'].filter(Boolean).join(' ')}>{item.label}</NavLink>
            : <a key={item.id} className="console-topnav-link" href={siteLinkHref(item.href)} target={item.external ? '_blank' : undefined} rel={item.external ? 'noreferrer' : undefined}>{item.label}{item.external && <ExternalLink size={12} aria-hidden="true" />}</a>)}
        </nav>
        <div className="topbar-spacer" />
        <LanguageSelector />
        <button className="icon-button topbar-theme" aria-label="Toggle color theme" onClick={toggle}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button>
        <SupportNavLink to={supportHref} {...support} />
        <div className="account-menu-wrap" ref={accountRef}>
          <button className="account-trigger" onClick={() => setAccountOpen((value) => !value)} aria-haspopup="menu" aria-expanded={accountOpen}>
            <span className="avatar" translate="no">{initials}</span><span className="account-name" translate="no">{accountName}</span><ChevronDown size={15} />
          </button>
          {accountMenu.present && <div ref={accountMenuRef} className="account-dropdown" role="menu" data-closing={accountMenu.closing || undefined} inert={accountMenu.closing || undefined}>
            <div className="account-summary" translate="no"><strong>{accountName}</strong><span>{user?.email}</span></div>
            <button role="menuitem" onClick={() => { setAccountOpen(false); navigate('/profile'); }}><Settings size={16} /> Account settings</button>
            <button role="menuitem" disabled={signingOut} onClick={signOut}><LogOut size={16} /> {signingOut ? 'Signing out…' : 'Sign out'}</button>
            {signOutError && <p className="account-menu-error" role="alert">{signOutError}</p>}
          </div>}
        </div>
      </header>
      <main className={`content${location.pathname === '/playground' ? ' content-playground' : ''}`} key={contentKey(location.pathname)}>
        <RouteBoundary>
          <Suspense fallback={<div className="route-loading"><LoadingState label="Loading page" /></div>}>
            <Outlet />
          </Suspense>
        </RouteBoundary>
      </main>
    </section>
  </div>;
}

type RouteBoundaryProps = { children: ReactNode; resetKey?: string };
type RouteBoundaryState = { error?: Error; resetKey?: string };

export class RouteBoundary extends Component<RouteBoundaryProps, RouteBoundaryState> {
  state: RouteBoundaryState = {};

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error('The page could not be loaded.') };
  }

  // A new resetKey clears the error without remounting children that work, so their state survives.
  static getDerivedStateFromProps(props: RouteBoundaryProps, state: RouteBoundaryState) {
    return props.resetKey === state.resetKey ? null : { error: undefined, resetKey: props.resetKey };
  }

  render() {
    if (this.state.error) {
      return <div className="route-loading"><ErrorState error={this.state.error} retry={() => window.location.reload()} /></div>;
    }
    return this.props.children;
  }
}

// The provider dashboard's sections share one key, so moving between them keeps its toasts and open dialogs.
// A provider's own page (/admin/providers/:id) keeps its own key, like every other path.
const providerSections = new Set(['overview', 'list', 'compare', 'changes', 'margins', 'accounts', 'log', 'health', 'errors']);
function contentKey(pathname: string) {
  const match = /^\/admin\/providers(?:\/([^/]+))?\/?$/.exec(pathname);
  return match && (!match[1] || providerSections.has(match[1])) ? '/admin/providers' : pathname;
}

function readSidebarPreference() {
  try { return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true'; } catch { return false; }
}

const portalRoutes = new Set(['/dashboard', '/api-keys', '/playground', '/usage', '/status', '/subscriptions', '/redeem', '/profile', '/support', '/admin/support']);
function isPortalRoute(href: string) { return portalRoutes.has(href); }
function siteLinkHref(href: string) { return href.startsWith('/') ? publicSiteHref(href) : href; }
