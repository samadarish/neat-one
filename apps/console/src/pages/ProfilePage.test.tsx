import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ProfilePage } from './ProfilePage';

vi.mock('../lib/auth', () => ({ useAuth: () => ({ capabilities: { profileWrites: true } }) }));
function render(role: 'user' | 'admin') {
  const client = new QueryClient();
  client.setQueryData(['profile'], { id: '385', username: 'Taylor', email: 'taylor@example.test', role, status: 'active', balance: '10.43', concurrency: 5 });
  try { return renderToStaticMarkup(<QueryClientProvider client={client}><ProfilePage /></QueryClientProvider>); }
  finally { client.clear(); }
}
describe('profile account details', () => {
  it('replaces the end-user role with concurrency and removes the bindings card and duplicate limit', () => {
    const html = render('user');
    expect(html).toContain('Concurrency'); expect(html).toContain('5 requests');
    expect(html).not.toContain('>Role<'); expect(html).not.toContain('Account bindings');
    expect(html).not.toContain('Authenticator &amp; passkeys'); expect(html).not.toContain('5 concurrent requests');
    expect(html).toContain('Available balance'); expect(html).toContain('Change password');
  });
  it('retains administrative account details', () => {
    const html = render('admin');
    expect(html).toContain('>Role<'); expect(html).toContain('Account bindings');
  });
});
