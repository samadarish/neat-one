'use client';
import { useEffect, useId, useState } from 'react';
import { useLocale } from '@kineticrouter/i18n/react';
import { componentNames, priceComponents, rateUnit, type PriceComponent } from '@kineticrouter/portal-contract';
import { startingRate, type ListedModel, type RateChoice } from '../data/live-models';
import { CheckIcon, ClipboardIcon } from './icons';
import { SwapIcon } from './motion';
import { providerLabel, ProviderLogo } from './provider-logo';

export function providerName(id: string) {
  const label = providerLabel(id);
  return label === 'Unknown provider' && id !== 'unknown' ? id : label;
}

function CopyId({ id }: { id: string }) {
  const [state, setState] = useState<'ready' | 'copied' | 'failed'>('ready');
  useEffect(() => {
    if (state === 'ready') return;
    const timeout = setTimeout(() => setState('ready'), 2200);
    return () => clearTimeout(timeout);
  }, [state]);
  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy ID';
  return <button type="button" className="mc-copy site-press" aria-label={label} data-copy={state} onClick={async () => {
    try { await navigator.clipboard.writeText(id); setState('copied'); }
    catch { setState('failed'); }
  }}>
    <SwapIcon name={state}>{state === 'copied' ? <CheckIcon /> : <ClipboardIcon />}</SwapIcon>
    <span className="mc-copy-hint" aria-live="polite">{label}</span>
  </button>;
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
      <dt>{componentNames[key]}</dt><dd><RateAmount value={rates[key]} /></dd>
    </div>)}</dl>
    <div className="mc-units"><span>{rateUnit(choice.model.mode)}</span>{choice.tier?.label && <strong>{choice.tier.label}</strong>}</div>
  </div>;
}

export function ModelCard({ model, choice = startingRate(model) }: { model: ListedModel; choice?: RateChoice }) {
  const nameId = useId();
  const { locale } = useLocale();
  const context = model.reference?.context;
  const groups = new Set(model.offers.map(o => o.group.id)).size;
  const multiplier = choice.model.appliedMultiplier;
  const provider = providerName(model.provider);
  return <article className="model-card surface site-card" aria-labelledby={nameId}>
    <header className="mc-identity">
      <span className="mc-logo" title={provider}>
        <ProviderLogo provider={model.provider} model={model.id} label={provider} className="h-4 w-4" />
      </span>
      <h3 id={nameId}><span translate="no">{model.name}</span>{model.newUntil && <> <NewBadge /></>}</h3>
      {choice.model.vision && <VisionBadge />}
    </header>
    <div className="mc-id">
      <code translate="no">{model.id}</code>
      <CopyId id={model.id} />
    </div>
    <div className="mc-meta">
      <div className="mc-group">
        <span className="sr-only">Group</span><strong translate="no">{choice.group.name}</strong>
        {multiplier !== undefined && <span className="mc-factor" title="Applied multiplier">{multiplier}×</span>}
        {groups > 1 && <span>+{groups - 1}</span>}
      </div>
      <div className="mc-specs">
        <span>Context <strong title={context ? fullSize.format(context) : undefined}>{context ? compact.format(context) : '—'}</strong></span>
        {model.releaseDate && <time dateTime={model.releaseDate} title="Release date">
          <span className="sr-only">Release date</span>
          {new Date(model.releaseDate).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}
        </time>}
      </div>
    </div>
    <MainRates choice={choice} />
  </article>;
}
