// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaygroundReasoning } from '@kineticrouter/portal-contract';
import { PlaygroundLimits, PlaygroundReasoningPicker } from './PlaygroundControls';

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function Picker({ disabled = false }: { disabled?: boolean }) {
  const [value, select] = useState<PlaygroundReasoning>('low');
  return <PlaygroundReasoningPicker value={value} disabled={disabled} onChange={select} />;
}

describe('Playground controls', () => {
  it('shows both limits and the compatibility guidance', () => {
    act(() => root.render(<PlaygroundLimits />));
    expect(host.textContent).toContain('use a harness');
    expect([...host.querySelectorAll('dd')].map(row => row.textContent)).toEqual(['32,000 characters', '8,192 tokens']);
  });

  it('anchors the text-only stack above the trigger and returns focus on Escape', () => {
    act(() => root.render(<Picker />));
    const trigger = host.querySelector('button')!;
    trigger.getBoundingClientRect = () => new DOMRect(110, 420, 147, 36);
    act(() => trigger.click());
    const popup = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(popup.style.left).toBe('110px');
    expect(popup.style.width).toBe('147px');
    expect(popup.style.bottom).toBe((window.innerHeight - 420 + 6) + 'px');
    expect(popup.querySelector('svg')).toBeNull();
    expect(popup.textContent).not.toContain('Reasoning');
    const input = popup.querySelector('input')!;
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-orientation')).toBe('vertical');
    expect(input.getAttribute('aria-valuetext')).toBe('Low');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (const [index, label] of ['Low', 'Medium', 'High'].entries()) {
      act(() => {
        set.call(input, String(index));
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(input.getAttribute('aria-valuetext')).toBe(label);
      expect(popup.querySelector('[data-selected="true"]')?.textContent).toBe(label);
    }
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('dismisses on an outside press and while a reply is running', () => {
    act(() => root.render(<Picker />));
    const trigger = host.querySelector('button')!;
    act(() => trigger.click());
    act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    act(() => trigger.click());
    act(() => root.render(<Picker disabled />));
    expect(trigger.disabled).toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
