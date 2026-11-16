import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { activeProviderIds, getProviderDisplayStatus, type ActiveProviderId } from '@kineticrouter/platform-config/providers';
import { usePresence } from '@kineticrouter/brand-ui';
import { ProviderIcon } from './ProviderIcon';

export function IntegrationProviderSelect({ value, onChange }: { value: ActiveProviderId; onChange(id: ActiveProviderId): void }) {
  const [open, setOpen] = useState(false), [active, setActive] = useState<number>(activeProviderIds.indexOf(value));
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const id = useId(), selected = getProviderDisplayStatus(value);
  const menu = useRef<HTMLDivElement>(null), presence = usePresence(open, menu);
  useEffect(() => {
    if (!open) return;
    list.current?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  useEffect(() => { list.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' }); }, [active, open]);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const choose = (provider: ActiveProviderId) => { onChange(provider); close(); };
  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(activeProviderIds[active]!); }
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      setActive(current => event.key === 'Home' ? 0 : event.key === 'End' ? activeProviderIds.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + activeProviderIds.length) % activeProviderIds.length);
    }
  }
  return <div className="integration-model-select" ref={root} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}>
    <span id={`${id}-label`} className="integration-model-label">Choose a company</span>
    <button ref={trigger} type="button" className="integration-model-trigger" aria-labelledby={`${id}-label ${id}-value`} aria-haspopup="listbox" aria-expanded={open} aria-controls={`${id}-list`}
      onClick={() => { setActive(activeProviderIds.indexOf(value)); setOpen(!open); }} onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setActive(activeProviderIds.indexOf(value)); setOpen(true); } }}>
      <ProviderIcon provider={value} size={19} /><span id={`${id}-value`}><strong>{selected.label}</strong><small>OpenAI-compatible API</small></span><span className="provider-availability verified">{selected.badgeLabel}</span><ChevronDown size={17} />
    </button>
    {presence.present && <div ref={menu} className="integration-model-menu" data-closing={presence.closing || undefined} inert={presence.closing || undefined}><div ref={list} id={`${id}-list`} role="listbox" aria-label="Companies" tabIndex={-1} aria-activedescendant={`${id}-option-${active}`} className="integration-model-options" onKeyDown={keyboard}>
      {activeProviderIds.map((provider, index) => <div key={provider} id={`${id}-option-${index}`} role="option" aria-selected={provider === value} data-active={active === index} className="integration-model-option" onMouseDown={event => event.preventDefault()} onMouseMove={() => setActive(index)} onClick={() => choose(provider)}>
        <ProviderIcon provider={provider} size={18} /><span><strong>{getProviderDisplayStatus(provider).label}</strong></span>{provider === value && <Check size={16} />}
      </div>)}
    </div></div>}
  </div>;
}
