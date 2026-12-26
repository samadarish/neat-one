// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationPill, SupportPills, useSupportNotices } from '@kineticrouter/brand-ui';
import { ActionPill, NotificationHost, useActionNotice } from '../apps/console/src/components/Notifications';

let root: Root, host: HTMLDivElement;
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const query = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const click = (selector: string) => act(async () => { query(selector).click(); });

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('notification pills', () => {
  it('pauses the remaining time while hovered or focused and starts a new timer for repeated text', async () => {
    function App() {
      const { notice, show, clear } = useActionNotice();
      return <NotificationHost support={null}>
        <button id="save" onClick={() => show('Saved')}>Save</button>
        <ActionPill notice={notice} onClose={clear} />
      </NotificationHost>;
    }
    await act(async () => root.render(<App />));
    await click('#save');
    await advance(3000);
    await click('#save');
    await advance(2000);
    const pill = query('.kr-notifications .kr-pill');
    const close = query('.kr-pill-dismiss');
    await act(async () => { pill.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    await advance(8000);
    await act(async () => { close.focus(); pill.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); });
    await advance(8000);
    await act(async () => close.blur());
    await advance(1999);
    expect(query('.kr-pill')?.textContent).toBe('Saved');
    await advance(1);
    expect(query('.kr-pill')).toBeNull();
  });

  it('times out warnings, reactions and undo separately, while errors require dismissal', async () => {
    const dismiss = vi.fn();
    await act(async () => root.render(<>
      <NotificationPill tone="warning" onDismiss={dismiss}>Warning</NotificationPill>
      <NotificationPill tone="support" duration={6500} onDismiss={dismiss}>Reaction</NotificationPill>
      <ActionPill notice={{ message: 'Changed', undoId: '1' }} onClose={dismiss} />
      <NotificationPill tone="error" onDismiss={dismiss}>Error</NotificationPill>
    </>));
    await advance(5999);
    expect(dismiss).not.toHaveBeenCalled();
    await advance(1);
    expect(host.textContent).toBe('ReactionChangedError');
    await advance(500);
    expect(host.textContent).toBe('ChangedError');
    await advance(3499);
    expect(host.textContent).toBe('ChangedError');
    await advance(1);
    await advance(60_000);
    expect(query('[role=alert]').textContent).toBe('Error');
    await click('.kr-pill-dismiss');
    expect(dismiss).toHaveBeenCalledTimes(4);
  });

  it('restarts the ten-second timeout only for the chat with a new message', async () => {
    let support: ReturnType<typeof useSupportNotices>;
    const open = vi.fn();
    function App() {
      support = useSupportNotices();
      return <SupportPills notices={support.notices} dismiss={support.dismiss} open={open} />;
    }
    await act(async () => root.render(<App />));
    await act(async () => {
      support.receive({ ticketId: 'a', id: '1', body: 'First', sequence: 1 });
      support.receive({ ticketId: 'b', id: '2', body: 'Other chat', sequence: 1 });
    });
    await advance(8_000);
    await act(async () => support.receive({ ticketId: 'a', id: '3', body: 'Latest', sequence: 2 }));
    await advance(2_000);
    expect(host.querySelectorAll('.kr-pill')).toHaveLength(1);
    expect(host.textContent).toContain('2 new messages');
    await advance(7_999);
    expect(host.textContent).toContain('Latest');
    await advance(1);
    expect(query('.kr-pill')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('groups by chat, ignores old events and keeps pills independent of page actions', async () => {
    let support: ReturnType<typeof useSupportNotices>;
    const open = vi.fn();
    function App({ route }: { route: string }) {
      support = useSupportNotices();
      return <NotificationHost support={<SupportPills notices={support.notices} dismiss={support.dismiss} open={open} />}>
        <section key={route}>{route === 'keys' && <ActionPill notice={{ message: 'Key created' }} onClose={() => {}} />}</section>
      </NotificationHost>;
    }
    await act(async () => root.render(<App route="keys" />));
    await act(async () => {
      support.receive({ ticketId: 'chat-a', id: '1', body: 'Hi', sequence: 1 }, true);
      support.receive({ ticketId: 'chat-a', id: '2', body: 'Old', sequence: 2 });
      support.receive({ ticketId: 'chat-a', id: '3', body: 'Latest', sequence: 3 });
      support.receive({ ticketId: 'chat-b', id: '4', body: '', sequence: 1 });
      support.receive({ ticketId: 'chat-a', id: '2', body: 'Old', sequence: 2 });
    });
    expect(host.querySelectorAll('.kr-notifications .kr-pill')).toHaveLength(3);
    expect(host.textContent).toContain('3 new messages');
    expect(host.textContent).toContain('Latest');
    expect(host.textContent).not.toContain('Old');
    await act(async () => root.render(<App route="profile" />));
    await advance(5_000);
    expect(host.querySelectorAll('.kr-pill')).toHaveLength(2);
    expect(host.textContent).toContain('Image');
    await click('.kr-pill-dismiss');
    expect(open).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Latest');
    await click('.kr-pill-content');
    expect(open).toHaveBeenCalledWith('chat-a');
    expect(query('.kr-pill')).toBeNull();
    await act(async () => support.receive({ ticketId: 'chat-a', id: '5', body: 'Another reply', sequence: 4 }));
    expect(host.textContent).toContain('New support message');
    await act(async () => root.render(<App key="another-account" route="profile" />));
    expect(host.textContent).not.toContain('Another reply');
  });
});
