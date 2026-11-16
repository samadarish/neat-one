import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { Check, ChevronDown, Copy } from 'lucide-react';
import { useTranslations } from '@kineticrouter/i18n/react';
import type { ConversationMessage } from '../lib/playground-state';

type MarkdownNode = NonNullable<ExtraProps['node']>;
type MarkdownChild = MarkdownNode['children'][number];

/** The plain text of a rendered code block, without the highlighting markup. */
function textOf(node: MarkdownChild | MarkdownNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(textOf).join('') : '';
}

/** A fenced block gets its language as a label and its own copy button. */
function CodeBlock({ node, children }: { node?: MarkdownNode; children?: ReactNode }) {
  const { text } = useTranslations();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const code = node?.children.find((child): child is MarkdownNode => child.type === 'element' && child.tagName === 'code');
  const classes = Array.isArray(code?.properties.className) ? code.properties.className.map(String) : [];
  const language = classes.find(name => name.startsWith('language-'))?.slice('language-'.length) ?? '';
  async function copy() {
    try {
      await navigator.clipboard.writeText(textOf(code).replace(/\n$/, ''));
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch { /* The code stays selectable when the clipboard is blocked. */ }
  }
  // This sits inside the message's translate="no" region, so the label is translated here.
  return <div className="playground-code">
    <div className="playground-code-bar">
      <span>{language || 'text'}</span>
      <button type="button" onClick={() => void copy()} aria-label={text(copied ? 'Copied' : 'Copy code')}>{copied ? <Check size={13} /> : <Copy size={13} />}</button>
    </div>
    <pre>{children}</pre>
  </div>;
}

const plugins = [remarkGfm];
// Only blocks that name a language are coloured; nothing is guessed.
const highlighting = [rehypeHighlight];
const components: Components = {
  a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
  img: ({ alt }) => <span className="playground-message-meta">[Image{alt ? `: ${alt}` : ''}]</span>,
  table: ({ children }) => <div className="playground-table-scroll"><table>{children}</table></div>,
  pre: ({ node, children }) => <CodeBlock node={node}>{children}</CodeBlock>,
};

export const PlaygroundMessage = memo(function PlaygroundMessage({ message, userLabel = 'You', usageDisplay = 'inline' }: { message: ConversationMessage; userLabel?: string; usageDisplay?: 'inline' | 'details' }) {
  const [copiedContent, setCopiedContent] = useState<string>();
  const copied = copiedContent === message.content;
  const [copyError, setCopyError] = useState(false);
  async function copy() {
    try { await navigator.clipboard.writeText(message.content); setCopiedContent(message.content); setCopyError(false); }
    catch { setCopyError(true); }
  }
  const usage = message.usage && <p className="playground-message-meta">{message.usage.inputTokens.toLocaleString()} input · {message.usage.outputTokens.toLocaleString()} output · {message.usage.totalTokens.toLocaleString()} total tokens</p>;
  // While a reply is still arriving, each new block of it fades in (see playground.css).
  return <article className={`playground-message playground-message-${message.role}`} data-message-id={message.id} data-streaming={(message.role === 'assistant' && !message.state) || undefined}>
    <div className="playground-message-heading"><strong>{message.role === 'user' ? userLabel : message.model ?? 'Model'}</strong>
      {message.role === 'assistant' && message.content && <button type="button" onClick={() => void copy()} aria-label={copied ? 'Response copied' : 'Copy response'}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>}
    </div>
    {message.content ? <div translate="no" className={`playground-message-text ${message.role === 'assistant' ? 'playground-markdown' : ''}`}>
      {message.role === 'assistant' ? <Markdown remarkPlugins={plugins} rehypePlugins={highlighting} skipHtml components={components}>{message.content}</Markdown> : message.content}
    </div> : message.state ? message.state === 'complete' && <p className="playground-message-meta">No text returned.</p> : <span className="playground-typing" aria-hidden="true"><i /><i /><i /></span>}
    {message.role === 'assistant' && message.state && message.durationMs !== undefined && Number.isFinite(message.durationMs) && message.durationMs >= 0 && <p className="playground-message-meta">{message.state === 'complete' ? 'Generated in' : message.state === 'stopped' ? 'Stopped after' : 'Interrupted after'} {(message.durationMs / 1000).toFixed(2)} s</p>}
    {usage && (usageDisplay === 'details' ? <details className="playground-message-details"><summary>Details <ChevronDown size={12} /></summary>{usage}</details> : usage)}
    {message.state === 'stopped' && <p className="playground-message-meta">Stopped</p>}
    {message.state === 'failed' && <p className="playground-message-meta">{message.content ? 'Response interrupted' : 'Request failed before a reply was received'}</p>}
    {message.limited && <p className="playground-message-meta">Output limit reached</p>}
    {copyError && <p className="playground-message-meta" role="status">Select the response text to copy it.</p>}
  </article>;
});
