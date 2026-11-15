// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaygroundMessage } from './PlaygroundMessage';

const reply = (content: string) => ({ id: 1, role: 'assistant' as const, model: 'chat', state: 'complete' as const, content });
const fence = '```';

describe('Playground code blocks', () => {
  it('labels a fenced block with its language and colours it', () => {
    const html = renderToStaticMarkup(<PlaygroundMessage message={reply(`Here:\n\n${fence}js\nconst total = 41 + 1; // sum\n${fence}`)} />);
    expect(html).toContain('class="playground-code"');
    expect(html).toMatch(/class="playground-code-bar"><span>js<\/span>/);
    expect(html).toContain('<span class="hljs-keyword">const</span>');
    expect(html).toContain('<span class="hljs-number">41</span>');
    expect(html).toContain('hljs-comment');
    expect(html).toContain('aria-label="Copy code"');
  });

  it('leaves a block without a language uncoloured, and does not guess one', () => {
    const html = renderToStaticMarkup(<PlaygroundMessage message={reply(`${fence}\nconst total = 42;\n${fence}`)} />);
    expect(html).toMatch(/class="playground-code-bar"><span>text<\/span>/);
    expect(html).not.toContain('hljs-keyword');
    expect(html).toContain('const total = 42;');
  });

  it('shows a language it does not know as plain code instead of failing', () => {
    const html = renderToStaticMarkup(<PlaygroundMessage message={reply(`${fence}madeuplang\nlet it be\n${fence}`)} />);
    expect(html).toMatch(/class="playground-code-bar"><span>madeuplang<\/span>/);
    expect(html).toContain('let it be');
  });

  it('keeps code inert and leaves inline code and prose alone', () => {
    const html = renderToStaticMarkup(<PlaygroundMessage message={reply(`Use \`npm test\` first.\n\n${fence}html\n<script>alert(1)</script>\n${fence}`)} />);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;');
    expect(html).toContain('<code>npm test</code>');
    expect(html.match(/class="playground-code"/g)).toHaveLength(1);
  });

  it('gives each block its own copy button', () => {
    const html = renderToStaticMarkup(<PlaygroundMessage message={reply(`${fence}js\nconst a = 1;\n${fence}\n\nthen\n\n${fence}python\nb = 2\n${fence}`)} />);
    expect(html.match(/aria-label="Copy code"/g)).toHaveLength(2);
    expect(html).toMatch(/<span>python<\/span>/);
  });
});

describe('copying a code block', () => {
  let host: HTMLDivElement, root: Root;
  const writeText = vi.fn(async (_text: string) => {});
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    writeText.mockClear();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('copies exactly the code of that block, confirms it, then returns to the copy icon', async () => {
    await act(async () => root.render(<PlaygroundMessage message={reply(`Intro\n\n${fence}js\nconst a = 1;\nconsole.log(a);\n${fence}\n\n${fence}python\nb = 2\n${fence}`)} />));
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.playground-code-bar button')];
    expect(buttons).toHaveLength(2);

    await act(async () => { buttons[1]!.click(); });
    expect(writeText).toHaveBeenCalledWith('b = 2');
    expect(buttons[1]!.getAttribute('aria-label')).toBe('Copied');
    // The other block and the whole-reply button are unaffected.
    expect(buttons[0]!.getAttribute('aria-label')).toBe('Copy code');

    await act(async () => { buttons[0]!.click(); });
    expect(writeText).toHaveBeenLastCalledWith('const a = 1;\nconsole.log(a);');

    await act(async () => { vi.advanceTimersByTime(1700); });
    expect(buttons[1]!.getAttribute('aria-label')).toBe('Copy code');
  });

  it('stays usable when the clipboard is blocked', async () => {
    writeText.mockRejectedValueOnce(new Error('blocked'));
    await act(async () => root.render(<PlaygroundMessage message={reply(`${fence}js\nconst a = 1;\n${fence}`)} />));
    const button = host.querySelector<HTMLButtonElement>('.playground-code-bar button')!;
    await act(async () => { button.click(); });
    expect(button.getAttribute('aria-label')).toBe('Copy code');
    expect(host.querySelector('pre')?.textContent).toContain('const a = 1;');
  });
});
