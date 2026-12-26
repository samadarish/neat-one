import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Info } from 'lucide-react';
import { usePresence } from '@kineticrouter/brand-ui';
import { useTranslations } from '@kineticrouter/i18n/react';
import {
  PLAYGROUND_INPUT_CHARACTERS, PLAYGROUND_OUTPUT_TOKENS, playgroundReasoningSchema, type PlaygroundReasoning,
} from '@kineticrouter/portal-contract';

export function PlaygroundLimits() {
  const { locale, text } = useTranslations();
  const format = new Intl.NumberFormat(locale);
  const title = useId();
  function amount(unit: string, count: number) {
    // Some languages place the unit before the number.
    const [prefix, suffix] = text(unit).split('{0}');
    return <dd translate="no">{prefix}<strong>{format.format(count)}</strong>{suffix}</dd>;
  }
  return <aside aria-labelledby={title} className="playground-limits">
    <h3 id={title}><Info size={17} aria-hidden="true" />Playground limits</h3>
    <p>Some model features are limited here. For the best compatibility, use a harness designed for your model.</p>
    <dl>
      <div><dt>Input per message</dt>{amount('{0} characters', PLAYGROUND_INPUT_CHARACTERS)}</div>
      <div><dt>Output per reply</dt>{amount('{0} tokens', PLAYGROUND_OUTPUT_TOKENS)}</div>
    </dl>
  </aside>;
}

const levels = playgroundReasoningSchema.options;
const labels: Record<PlaygroundReasoning, string> = { low: 'Low', medium: 'Medium', high: 'High' };

type ReasoningProps = { value: PlaygroundReasoning; onChange: (level: PlaygroundReasoning) => void; disabled: boolean };

export function PlaygroundReasoningPicker({ value, onChange, disabled }: ReasoningProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const range = useRef<HTMLInputElement>(null);
  const presence = usePresence(open && !disabled, panel);
  const selected = levels.indexOf(value);

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!open) return;
    if (disabled) { setOpen(false); return; }
    const button = trigger.current, menu = panel.current;
    if (!button || !menu) return;

    // The composer scrolls when the prompt grows. Anchor the portal to the
    // button itself so the scroll container can never clip the choices.
    const place = () => {
      const bounds = button.getBoundingClientRect();
      menu.style.width = bounds.width + 'px';
      menu.style.left = bounds.left + 'px';
      menu.style.bottom = (window.innerHeight - bounds.top + 6) + 'px';
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.contains(target) && !button.contains(target)) setOpen(false);
    };
    place();
    range.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(button);
    if (button.form) observer.observe(button.form);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('pointerdown', outside);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', outside);
    };
  }, [open, disabled]);

  return <>
    <button type="button" ref={trigger} className="playground-reasoning" disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open && !disabled} aria-controls={open ? id : undefined}
      onClick={() => setOpen(current => !current)}
      onKeyDown={event => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); }
      }}>
      <span>Reasoning</span>
      <strong>{levels.map(level => <span key={level} hidden={level !== value}>{labels[level]}</span>)}</strong>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    {presence.present && createPortal(
      <div ref={panel} id={id} role="dialog" aria-label="Reasoning"
        className="row-actions-menu playground-reasoning-menu" data-above
        data-closing={presence.closing || undefined} inert={presence.closing || undefined}>
        <div className="playground-reasoning-scale">
          <input ref={range} type="range" aria-label="Reasoning" aria-orientation="vertical" aria-valuetext={labels[value]}
            min={0} max={levels.length - 1} step={1} value={selected}
            onChange={event => onChange(levels[event.currentTarget.valueAsNumber]!)}
            onBlur={event => { if (event.relatedTarget !== trigger.current) setOpen(false); }}
            onKeyDown={event => {
              if (event.key === 'Tab') { close(); return; }
              if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') {
                event.preventDefault(); event.stopPropagation(); close();
              }
            }} />
          <div aria-hidden="true" className="playground-reasoning-highlight" style={{ transform: 'translateY(-' + selected * 100 + '%)' }} />
          {levels.map(level => <span key={level} aria-hidden="true" data-selected={level === value}>{labels[level]}</span>)}
        </div>
      </div>, document.body)}
  </>;
}
