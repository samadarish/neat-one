'use client';

import { useEffect, useRef, useState } from 'react';
import { trackDocsCopy } from '@kineticrouter/analytics-client';
import { CheckIcon, ClipboardIcon } from './icons';
import { SwapIcon } from './motion';
import { useLocale } from '@kineticrouter/i18n/react';

export function CopyPageButton({ text }: { text: string }) {
  const { locale } = useLocale();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      const article = document.querySelector<HTMLElement>('.docs-article');
      await navigator.clipboard.writeText(locale === 'en' ? text : article?.innerText ?? text); trackDocsCopy(); setCopied(true); setError('');
      clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1600);
    } catch { setError('Could not copy. Select the guide text to copy it manually.'); }
  }
  return <div className="docs-page-copy"><button type="button" onClick={copy} className="float-right mb-2 inline-flex h-8 items-center gap-2 rounded-md border border-border px-3 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"><SwapIcon name={copied ? 'copied' : 'copy'}>{copied ? <CheckIcon className="h-3.5 w-3.5" /> : <ClipboardIcon className="h-3.5 w-3.5" />}</SwapIcon>{copied ? 'Copied' : 'Copy page'}</button><span role="status">{error || (copied ? 'Copied' : '')}</span></div>;
}
