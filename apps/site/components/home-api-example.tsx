'use client';
import { SiteLink } from './site-link';
import { trackDocsCopy } from '@kineticrouter/analytics-client';

import { Fragment, useEffect, useRef, useState } from 'react';
import { providerDisplayIds } from '@kineticrouter/platform-config/providers';
import { defaultProviderModel, openAICompatibleExamples } from '@kineticrouter/platform-config/models';
import type { ProviderId } from '@/data/provider-availability';
import type { SiteConfig, SiteProviderMap } from '@/data/site-config';
import { ArrowRightIcon, CheckIcon, ClipboardIcon } from './icons';
import { useSlidingIndicator } from '@kineticrouter/brand-ui';
import { SwapIcon } from './motion';
import { HomeProviderLogo } from './home-provider-logo';

type SyntaxKind = 'keyword' | 'string' | 'property' | 'number';
type HomeProviderId = ProviderId;
const allProviders = providerDisplayIds;
const pythonTokenPattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(from|import|as|return|await|async|def|class|if|else|for|in|True|False|None)\b|([A-Za-z_]\w*)(?=\s*=)|(\b\d+(?:\.\d+)?\b)/g;

function syntaxKind(match: RegExpExecArray): SyntaxKind {
  if (match[1]) return 'string';
  if (match[2]) return 'keyword';
  if (match[3]) return 'property';
  return 'number';
}

function SyntaxColoredCode({ source }: { source: string }) {
  return source.split('\n').map((line, lineIndex, lines) => {
    const parts: Array<{ text: string; kind?: SyntaxKind }> = [];
    let cursor = 0;
    pythonTokenPattern.lastIndex = 0;
    for (let match = pythonTokenPattern.exec(line); match; match = pythonTokenPattern.exec(line)) {
      if (match.index > cursor) parts.push({ text: line.slice(cursor, match.index) });
      parts.push({ text: match[0], kind: syntaxKind(match) });
      cursor = match.index + match[0].length;
    }
    if (cursor < line.length) parts.push({ text: line.slice(cursor) });
    return (
      <Fragment key={`${lineIndex}-${line}`}>
        {parts.map((part, index) => part.kind
          ? <span key={`${index}-${part.text}`} className={`syntax-${part.kind}`}>{part.text}</span>
          : <Fragment key={`${index}-${part.text}`}>{part.text}</Fragment>)}
        {lineIndex < lines.length - 1 && '\n'}
      </Fragment>
    );
  });
}

function providerExample(providers: SiteProviderMap, id: HomeProviderId) {
  if (id === 'meta') return '';
  return openAICompatibleExamples(defaultProviderModel(id).id, providers[id].baseUrl!).python;
}

export function HomeApiExample({ home, providers, modelCount }: { home: SiteConfig['home']; providers: SiteProviderMap; modelCount: number }) {
  const homepageProviders = providers;
  const enabledProviders = allProviders.filter((id) => homepageProviders[id].enabled);
  const providerOrder = enabledProviders.length ? enabledProviders : allProviders;
  const [provider, setProvider] = useState<HomeProviderId>(providerOrder[0]);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const copyAttempt = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tabList = useRef<HTMLDivElement>(null);
  // The code cross-fades only on a switch the reader makes, never on the first paint.
  const [switched, setSwitched] = useState(false);
  useSlidingIndicator(tabList, '[aria-selected="true"]');
  const selectedStatus = homepageProviders[provider];
  const code = providerExample(providers, provider);
  const available = selectedStatus.enabled && selectedStatus.interactionMode !== 'reference-only';
  const selectedTabId = `home-provider-tab-${provider}`;
  useEffect(() => () => { copyAttempt.current += 1; clearTimeout(copyTimer.current); }, []);

  function selectProvider(next: HomeProviderId) {
    copyAttempt.current += 1;
    clearTimeout(copyTimer.current);
    if (next !== provider) setSwitched(true);
    setProvider(next);
    setCopied(false);
    setCopyError('');
  }

  function handleTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, item: HomeProviderId) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = providerOrder.indexOf(item);
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? providerOrder.length - 1
        : event.key === 'ArrowRight'
          ? (currentIndex + 1) % providerOrder.length
          : (currentIndex - 1 + providerOrder.length) % providerOrder.length;
    const next = providerOrder[nextIndex];
    selectProvider(next);
    document.getElementById(`home-provider-tab-${next}`)?.focus();
  }

  async function copy() {
    if (!available) return;
    const attempt = ++copyAttempt.current;
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(code);
      if (attempt !== copyAttempt.current) return;
      trackDocsCopy();
      setCopied(true);
      setCopyError('');
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1_200);
    } catch {
      if (attempt !== copyAttempt.current) return;
      setCopied(false);
      setCopyError('Could not copy. Select the code to copy it manually.');
    }
  }

  return (
    <>
      <div className="relative overflow-hidden pb-10 pt-4 md:pb-16 md:pt-5">
        <div className="relative z-10 mx-auto max-w-5xl px-4 text-center">
          {home.eyebrow && <p className="mb-3 text-xs font-semibold uppercase tracking-[.18em] text-primary">{home.eyebrow}</p>}
          <p className="mx-auto max-w-2xl text-sm leading-7 text-muted-foreground">{home.description}</p>

        <div aria-label="Choose a model provider" className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          {providerOrder.map((id) => {
            const status = homepageProviders[id];
            const active = provider === id;
            return (
              <button key={id} type="button" aria-pressed={active} onClick={() => selectProvider(id)} className="provider-pill inline-flex h-10 items-center gap-2 rounded-full border px-4 text-sm font-semibold shadow-lg">
                <HomeProviderLogo provider={id} className="h-4 w-4" />
                {status.label}
                <span className="home-provider-status text-[8px] tracking-wider" data-status={status.badgeLabel.toLowerCase()}>{status.badgeLabel.toUpperCase()}</span>
              </button>
            );
          })}
        </div>

        <div className="mx-auto mt-8 grid w-full max-w-lg grid-cols-2 gap-3 sm:gap-4">
          <SiteLink href={home.primaryCta.href} className="brand-cta inline-flex min-h-14 min-w-0 items-center justify-center rounded-lg px-3 py-3 text-center text-sm font-semibold leading-snug shadow-lg transition sm:min-h-[60px] sm:px-4 sm:text-base">{home.primaryCta.label} <ArrowRightIcon className="ml-2 h-5 w-5 shrink-0" /></SiteLink>
          <SiteLink href={home.secondaryCta.href} className="site-press inline-flex min-h-14 min-w-0 items-center justify-center rounded-lg border border-primary px-3 py-3 text-center text-sm font-semibold leading-snug text-primary transition hover:bg-primary hover:text-white sm:min-h-[60px] sm:px-4 sm:text-base">{home.secondaryCta.label}</SiteLink>
        </div>

        <div className="mx-auto mt-8 max-w-xl overflow-hidden rounded-lg border border-border bg-[var(--code)] text-left shadow-2xl">
          <div ref={tabList} className="site-glide flex min-h-11 items-end overflow-x-auto border-b border-border/70 px-2" role="tablist" aria-label="API provider examples">
            <span key="indicator" aria-hidden="true" className="site-indicator provider-code-indicator" />
            {providerOrder.map((id) => {
              const status = homepageProviders[id];
              const active = provider === id;
              return (
                <button key={id} id={`home-provider-tab-${id}`} type="button" role="tab" aria-selected={active} aria-controls="home-provider-panel" tabIndex={active ? 0 : -1} onClick={() => selectProvider(id)} onKeyDown={(event) => handleTabKeyDown(event, id)} className="provider-code-tab inline-flex h-11 shrink-0 items-center gap-1.5 border-b-2 px-3 text-xs font-medium">
                  <HomeProviderLogo provider={id} className="h-3.5 w-3.5" />
                  {status.label}
                </button>
              );
            })}
            <button type="button" aria-label={available ? 'Copy code' : `${selectedStatus.label} example is ${selectedStatus.badgeLabel} and cannot be copied`} disabled={!available} onClick={copy} className="ml-auto flex h-11 shrink-0 items-center gap-1 px-2 text-xs text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"><SwapIcon name={copied ? 'copied' : 'copy'}>{copied ? <CheckIcon className="h-3.5 w-3.5" /> : <ClipboardIcon className="h-3.5 w-3.5" />}</SwapIcon>{copied && <span className="site-fade-in">Copied</span>}</button>
          </div>

          <div id="home-provider-panel" role="tabpanel" aria-labelledby={selectedTabId} tabIndex={0}>
            {available
              ? <pre key={provider} data-panel-in={switched || undefined} className="h-[278px] overflow-auto p-4 font-mono text-[12px] leading-[1.75] text-foreground sm:h-[292px] sm:text-[13px]"><code><SyntaxColoredCode source={code} /></code></pre>
              : <div key={provider} data-panel-in={switched || undefined} className="grid h-[278px] place-items-center p-8 text-center sm:h-[292px]"><div><HomeProviderLogo provider={provider} className="mx-auto h-9 w-9" /><strong className="mt-4 block text-sm">{selectedStatus.protocolLabel} route is {selectedStatus.badgeLabel.toLowerCase()}</strong><p className="mx-auto mt-2 max-w-sm text-xs leading-6 text-muted-foreground">{selectedStatus.summary} {selectedStatus.evidenceNote}</p></div></div>}
          </div>
        </div>

        <p className="mt-2 text-xs text-muted-foreground" role="status">{copyError || (copied ? 'Code copied' : '')}</p>

        <div className="mx-auto mt-7 grid max-w-3xl grid-cols-2 gap-2 sm:gap-3">
          <div><strong className="block text-[17px] font-semibold tracking-tight sm:text-2xl">{modelCount} models</strong><span className="text-xs leading-tight text-muted-foreground sm:text-xs">Current catalog<br className="sm:hidden" /> snapshot</span></div>
          <div><strong className="block text-[17px] font-semibold tracking-tight sm:text-2xl">57 docs</strong><span className="text-xs leading-tight text-muted-foreground sm:text-xs">Status-marked<br className="sm:hidden" /> references</span></div>
        </div>
      </div>
      </div>
    </>
  );
}
