import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useTranslations } from '@kineticrouter/i18n/react';
import { PortalShell, RouteBoundary } from './components/PortalShell';
import { ErrorState, LoadingState } from './components/Ui';
import { useAuth } from './lib/auth';
import { pageNameFor, setPageTitle } from './lib/page-title';
import { SupportProvider } from './lib/support-context';
import { PlaygroundGate, PlaygroundProvider } from './lib/playground-context';
import { PlaygroundIntroductionProvider } from './lib/playground-introduction-context';
import { SignInPage } from './pages/SignInPage';
const SignUpPage = lazy(() => import('./pages/SignUpPage').then(module => ({ default: module.SignUpPage })));

const DashboardPage = lazy(() => import('./pages/DashboardPage').then((module) => ({ default: module.DashboardPage })));
const ApiKeysPage = lazy(() => import('./pages/ApiKeysPage').then((module) => ({ default: module.ApiKeysPage })));
const PlaygroundPage = lazy(() => import('./pages/PlaygroundPage').then((module) => ({ default: module.PlaygroundPage })));
const PlaygroundSettingsPage = lazy(() => import('./pages/PlaygroundSettingsPage').then((module) => ({ default: module.PlaygroundSettingsPage })));
const PlaygroundChatsPage = lazy(() => import('./pages/PlaygroundChatsPage').then(module => ({ default: module.PlaygroundChatsPage })));
const UsagePage = lazy(() => import('./pages/UsagePage').then((module) => ({ default: module.UsagePage })));
const StatusPage = lazy(() => import('./pages/StatusPage').then((module) => ({ default: module.StatusPage })));
const SubscriptionsPage = lazy(() => import('./pages/SubscriptionsPage').then((module) => ({ default: module.SubscriptionsPage })));
const RedeemPage = lazy(() => import('./pages/RedeemPage').then((module) => ({ default: module.RedeemPage })));
const ProfilePage = lazy(() => import('./pages/ProfilePage').then((module) => ({ default: module.ProfilePage })));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage').then(module => ({ default: module.AnalyticsPage })));
const MetricsPage = lazy(() => import('./pages/MetricsPage').then(module => ({ default: module.MetricsPage })));
const WebsiteSettingsPage = lazy(() => import('./pages/WebsiteSettingsPage').then(module => ({ default: module.WebsiteSettingsPage })));
const SupportPage = lazy(() => import('./pages/SupportPage').then(module => ({ default: module.SupportPage })));
const SupportWelcomePage = lazy(() => import('./pages/SupportWelcomePage').then(module => ({ default: module.SupportWelcomePage })));
const ProvidersLayout = lazy(() => import('./providers/pages/ProvidersLayout').then(module => ({ default: module.ProvidersLayout })));
const ProvidersPage = lazy(() => import('./providers/pages/ProvidersPage').then(module => ({ default: module.ProvidersPage })));
const ProviderDetailPage = lazy(() => import('./providers/pages/ProviderDetailPage').then(module => ({ default: module.ProviderDetailPage })));

export function App() {
  const auth = useAuth();
  const location = useLocation();
  const { text } = useTranslations();
  const isAdmin = auth.user?.role === 'admin' && auth.user.status === 'active';
  // Each tab says which page it holds, in the reader's language.
  useEffect(() => { const name = pageNameFor(location.pathname); setPageTitle(name ? text(name) : ''); }, [location.pathname, text]);
  if (auth.loading) return <div className="app-loading"><span className="brand-mark app-loading-mark" /><LoadingState label="Opening your console" /></div>;
  if (auth.error) return <div className="app-loading"><ErrorState error={auth.error} retry={() => void auth.refresh()} /></div>;
  return <Routes>
    <Route path="/sign-in" element={<SignInPage />} />
    <Route path="/sign-up" element={<RouteBoundary key="email"><Suspense fallback={<LoadingState label="Loading page" />}><SignUpPage /></Suspense></RouteBoundary>} />
    <Route path="/auth/google/complete" element={<RouteBoundary key="google"><Suspense fallback={<LoadingState label="Loading page" />}><SignUpPage google /></Suspense></RouteBoundary>} />
    <Route element={auth.authenticated && auth.user ? <PlaygroundIntroductionProvider key={auth.user.id} userId={auth.user.id} enabled={auth.playgroundEnabled}><PlaygroundProvider userId={auth.user.id}><SupportProvider><PortalShell /></SupportProvider></PlaygroundProvider></PlaygroundIntroductionProvider> : <Navigate to="/sign-in" replace state={{ from: location.pathname + location.search }} />}>
      <Route path="/dashboard" element={<DashboardPage />} />
      <Route path="/support" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <Navigate to={`/admin/support${location.search}`} replace /> : <SupportPage />} />
      <Route path="/admin/support" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <SupportPage admin /> : <ErrorState error={new Error('Administrator access is required.')} />} />
      <Route path="/admin/support/welcome" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <SupportWelcomePage /> : <ErrorState error={new Error('Administrator access is required.')} />} />
      <Route path="/api-keys" element={<ApiKeysPage />} />
      <Route path="/playground" element={auth.playgroundEnabled ? <PlaygroundGate><PlaygroundPage /></PlaygroundGate> : <Navigate to="/dashboard" replace />} />
      <Route path="/admin/playground" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <PlaygroundSettingsPage /> : <ErrorState error={new Error('Administrator access is required.')} />} />
      <Route path="/admin/playground/chats" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <PlaygroundChatsPage /> : <ErrorState error={new Error('Administrator access is required.')} />} />
      <Route path="/admin/website" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <WebsiteSettingsPage /> : <ErrorState error={new Error('Administrator access is required.')} />} />
      <Route path="/usage" element={<UsagePage />} />
      <Route path="/status" element={<StatusPage />} />
      <Route path="/subscriptions" element={auth.capabilities?.subscriptions !== false && auth.user?.runMode !== 'simple' ? <SubscriptionsPage /> : <Navigate to="/dashboard" replace />} />
      <Route path="/redeem" element={<RedeemPage />} />
      <Route path="/profile" element={<ProfilePage />} />
      <Route path="/analytics" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <AnalyticsPage /> : <ErrorState error={new Error('Administrator access is required.')} />} />
      <Route path="/admin/metrics" element={auth.user?.role === 'admin' && auth.user.status === 'active' ? <MetricsPage /> : <ErrorState error={new Error('Administrator access is required.')} />} />
      <Route path="/admin/providers" element={isAdmin ? <ProvidersLayout /> : <ErrorState error={new Error('Administrator access is required.')} />}>
        <Route index element={<ProvidersPage view="overview" />} />
        <Route path="overview" element={<Navigate to="/admin/providers" replace />} />
        <Route path="list" element={<ProvidersPage view="list" />} />
        <Route path="compare" element={<ProvidersPage view="compare" />} />
        <Route path="changes" element={<ProvidersPage view="changes" />} />
        <Route path="margins" element={<ProvidersPage view="margins" />} />
        <Route path="accounts" element={<ProvidersPage view="accounts" />} />
        <Route path="log" element={<ProvidersPage view="log" />} />
        <Route path="health" element={<ProvidersPage view="health" />} />
        <Route path="errors" element={<ProvidersPage view="errors" />} />
        <Route path=":id" element={<ProviderDetailPage />} />
      </Route>
    </Route>
    <Route path="/" element={<Navigate to={auth.authenticated ? '/dashboard' : '/sign-in'} replace />} />
    <Route path="*" element={<Navigate to={auth.authenticated ? '/dashboard' : '/sign-in'} replace />} />
  </Routes>;
}
