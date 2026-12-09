// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { pageNameFor, setPageTitle, setTitleUnreadCount } from './page-title';

beforeEach(() => { setPageTitle(''); setTitleUnreadCount(0); });

describe('tab title', () => {
  it('names the page, then the product', () => {
    setPageTitle('API Keys');
    expect(document.title).toBe('API Keys · kineticRouter');
    setPageTitle('');
    expect(document.title).toBe('kineticRouter');
  });

  it('puts waiting support messages first and keeps the page name when either changes', () => {
    setPageTitle('Usage');
    setTitleUnreadCount(3);
    expect(document.title).toBe('(3) Usage · kineticRouter');
    setPageTitle('Dashboard');
    expect(document.title).toBe('(3) Dashboard · kineticRouter');
    setTitleUnreadCount(0);
    expect(document.title).toBe('Dashboard · kineticRouter');
    for (const invalid of [-2, Number.NaN, Number.POSITIVE_INFINITY]) { setTitleUnreadCount(invalid); expect(document.title).toBe('Dashboard · kineticRouter'); }
  });

  it.each([
    ['/dashboard', 'Dashboard'], ['/api-keys', 'API Keys'], ['/playground', 'Playground'], ['/usage', 'Usage'],
    ['/status', 'Channel Status'], ['/subscriptions', 'My Subscriptions'], ['/redeem', 'Redeem'], ['/profile', 'Profile'],
    ['/support', 'Support'], ['/admin/support', 'Support'], ['/admin/support/welcome', 'Welcome messages'],
    ['/admin/playground', 'Model settings'], ['/admin/playground/chats', 'Playground chats'], ['/admin/website', 'Website settings'],
    ['/admin/metrics', 'Metrics'], ['/analytics', 'Analytics'], ['/sign-in', 'Sign in'], ['/sign-up', 'Create account'],
    ['/admin/providers', 'Providers'], ['/admin/providers/compare', 'Providers'], ['/admin/providers/acme-1a2b3c', 'Providers'],
  ])('names %s as %s', (path, name) => { expect(pageNameFor(path)).toBe(name); });

  it('gives unknown paths no name and does not confuse paths that share a prefix', () => {
    expect(pageNameFor('/')).toBe('');
    expect(pageNameFor('/nowhere')).toBe('');
    expect(pageNameFor('/usage-export')).toBe('');
    expect(pageNameFor('/admin/playground/chats/42')).toBe('Playground chats');
  });
});
