const PRODUCT = 'kineticRouter';
let page = '';
let unread = 0;

/**
 * The one place that writes the tab title, so the page name and the unread
 * support count never overwrite each other: "(3) API Keys · kineticRouter".
 */
function render() {
  if (typeof document === 'undefined') return;
  document.title = `${unread > 0 ? `(${unread}) ` : ''}${page ? `${page} · ` : ''}${PRODUCT}`;
}

/** Names the current page. Pass an empty string for a page with no name of its own. */
export function setPageTitle(name: string): void {
  page = name;
  render();
}

/** Shows how many support messages are waiting, ahead of the page name. */
export function setTitleUnreadCount(count: number): void {
  unread = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  render();
}

/** Page names by route, longest match first. Labels are existing navigation strings. */
const PAGE_NAMES: Array<[path: string, label: string]> = [
  ['/admin/support/welcome', 'Welcome messages'],
  ['/admin/playground/chats', 'Playground chats'],
  ['/admin/playground', 'Model settings'],
  ['/admin/website', 'Website settings'],
  ['/admin/providers', 'Providers'],
  ['/admin/metrics', 'Metrics'],
  ['/admin/support', 'Support'],
  ['/dashboard', 'Dashboard'],
  ['/api-keys', 'API Keys'],
  ['/playground', 'Playground'],
  ['/usage', 'Usage'],
  ['/status', 'Channel Status'],
  ['/subscriptions', 'My Subscriptions'],
  ['/redeem', 'Redeem'],
  ['/profile', 'Profile'],
  ['/analytics', 'Analytics'],
  ['/support', 'Support'],
  ['/sign-in', 'Sign in'],
  ['/sign-up', 'Create account'],
  ['/auth/google/complete', 'Create account'],
];

/** The untranslated name of the page at `pathname`, or an empty string. */
export function pageNameFor(pathname: string): string {
  return PAGE_NAMES.find(([path]) => pathname === path || pathname.startsWith(`${path}/`))?.[1] ?? '';
}
