'use client';
import { useEffect, useId, useState, type MouseEvent } from 'react';
import { useLocale } from '@kineticrouter/i18n/react';
import { componentNames, priceComponents, rateUnit, type PriceComponent } from '@kineticrouter/portal-contract';
import { startingRate, type ListedModel, type RateChoice } from '../data/live-models';
import { CheckIcon, ClipboardIcon } from './icons';
import { SwapIcon } from './motion';
import { providerLabel, ProviderLogo } from './provider-logo';
import { useSiteNotice } from './site-notice-context';

export function providerName(id: string) {
  const label = providerLabel(id);
  return label === 'Unknown provider' && id !== 'unknown' ? id : label;
}

function useModelCopy(id: string) {
  const notify = useSiteNotice();
  const [feedback, setFeedback] = useState<{ copied: boolean }>();
  useEffect(() => {
    if (!feedback) return;
    const timeout = setTimeout(() => setFeedback(undefined), 2200);
    return () => clearTimeout(timeout);
  }, [feedback]);

  async function copy(event: MouseEvent<HTMLElement>) {
    // A drag to select a rate or ID should leave the clipboard alone.
    const selection = window.getSelection();
    if (event.detail && selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)
      && !(event.target as Element).closest('button')) return;

    let copied = false;
    try { await navigator.clipboard.writeText(id); copied = true; }
    catch { /* The notice keeps the ID available to copy manually. */ }
    setFeedback({ copied });
    notify(<><strong>{copied ? 'Copied' : 'Copy failed'}</strong><span translate="no">{id}</span></>, copied ? 'success' : 'error');
  }
  const state = !feedback ? 'ready' : feedback.copied ? 'copied' : 'failed';
  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy ID';
  return { copy, state, label };
}

// Offset neighboring badges without restarting them when a card changes position.
let lastVisionPhase: number | undefined;
function setVisionPhase(badge: HTMLSpanElement | null) {
  if (!badge) return;
  const random = Math.random();
  lastVisionPhase = lastVisionPhase === undefined ? random : (lastVisionPhase + 0.22 + random * 0.06) % 1;
  badge.style.setProperty('--vision-phase', String(-lastVisionPhase));
}

function VisionBadge() {
  return <span ref={setVisionPhase} className="mc-vision" translate="no">Vision</span>;
}

export function NewBadge() {
  return <span className="mc-new">New</span>;
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
const fullSize = new Intl.NumberFormat('en');
const price = new Intl.NumberFormat('en', { maximumSignificantDigits: 12, useGrouping: false });
export function RateAmount({ value }: { value?: string }) {
  return value === undefined ? <>—</> : <span title={value} translate="no">{price.format(Number(value))}</span>;
}

function MainRates({ choice }: { choice: RateChoice }) {
  const rates = choice.tier?.rates;
  const cache = rates?.cacheRead === undefined && rates?.cacheWrite !== undefined ? 'cacheWrite' : 'cacheRead';
  const main: PriceComponent[] = choice.model.mode === 'token' ? ['input', 'output', cache] : ['perRequest'];
  const columns = !rates || main.some(key => rates[key] !== undefined) ? main :
    priceComponents.filter(key => rates[key] !== undefined).slice(0, 3);
  if (!rates || !columns.length) return <p className="mc-rates mc-missing">Price unavailable</p>;
  return <div className="mc-rates">
    <dl>{columns.map(key => <div key={key}>
      <dt>{componentNames[key]}</dt>
      <dd>{rates[key] !== undefined && <small aria-hidden="true">$</small>}<RateAmount value={rates[key]} /></dd>
    </div>)}</dl>
    <div className="mc-units"><span>{rateUnit(choice.model.mode)}</span>{choice.tier?.label && <strong>{choice.tier.label}</strong>}</div>
  </div>;
}

export function ModelCard({ model, choice = startingRate(model) }: { model: ListedModel; choice?: RateChoice }) {
  const nameId = useId();
  const { copy, state, label } = useModelCopy(model.id);
  const { locale } = useLocale();
  const context = model.reference?.context;
  const multiplier = choice.model.appliedMultiplier;
  const provider = providerName(model.provider);
  return <article className="model-card surface site-card" aria-labelledby={nameId} onClick={copy}>
    <header className="mc-identity">
      <span className="mc-logo" title={provider}>
        <ProviderLogo provider={model.provider} model={model.id} label={provider} className="h-4 w-4" />
      </span>
      <div className="mc-group">
        <span className="sr-only">Group</span><strong translate="no">{choice.group.name}</strong>
        {multiplier !== undefined && <span className="mc-factor" title="Applied multiplier">{multiplier}×</span>}
      </div>
      {model.newUntil && <NewBadge />}
      {choice.model.vision && <VisionBadge />}
    </header>
    <div className="mc-id">
      <h3 id={nameId} className="mc-title" translate="no"><code>{model.id}</code></h3>
      <button type="button" className="mc-copy site-press" aria-label={label} aria-describedby={nameId} data-copy={state}>
        <SwapIcon name={state}>{state === 'copied' ? <CheckIcon /> : <ClipboardIcon />}</SwapIcon>
        <span className="mc-copy-hint" aria-hidden="true">{label}</span>
      </button>
    </div>
    <div className="mc-specs">
      <span>Context <strong title={context ? fullSize.format(context) : undefined}>{context ? compact.format(context) : '—'}</strong></span>
      {model.releaseDate && <time dateTime={model.releaseDate} title="Release date">
        <span className="sr-only">Release date</span>
        {new Date(model.releaseDate).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}
      </time>}
    </div>
    <MainRates choice={choice} />
  </article>;
}
