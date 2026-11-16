import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Image as ImageIcon, Reply, SmilePlus, X } from 'lucide-react';
import { OriginalText, useTranslations } from '@kineticrouter/i18n/react';
import type { SupportQuotedMessage, SupportReaction, SupportReactionEmoji, SupportSender } from '@kineticrouter/portal-contract';
import { groupSupportReactions, SUPPORT_REACTIONS, supportReaction } from '../lib/support-reactions';

const excerpt = (quote: SupportQuotedMessage) => quote.body.replace(/\s+/g, ' ').trim();
/** The quote's tooltip; a constant so the translation collector finds it. */
const SHOW_ORIGINAL = 'Show original message';

/** The quoted message at the top of a reply. Choosing it shows the original. */
export function SupportQuote({ quote, author, onShow }: { quote: SupportQuotedMessage; author: string; onShow(): void }) {
  const { text } = useTranslations();
  const body = excerpt(quote);
  return <button type="button" className="support-quote" onClick={onShow} aria-label={`Replying to ${text(author)}: ${body || text('Image')}. Show original message`} data-tip={SHOW_ORIGINAL}>
    <span className="support-quote-copy">
      <span className="support-quote-author">{author}</span>
      <span className="support-quote-text">{quote.image && <ImageIcon size={13} aria-hidden="true" />}{body ? <OriginalText>{body}</OriginalText> : 'Image'}</span>
    </span>
    {quote.image && <img className="support-quote-thumb" src={quote.image.url} alt="" loading="lazy" decoding="async" />}
  </button>;
}

/** What the next message answers, above the message field. */
export function SupportReplyPreview({ quote, author, onCancel, closing }: { quote: SupportQuotedMessage; author: string; onCancel(): void; closing?: boolean }) {
  const { text } = useTranslations();
  const body = excerpt(quote);
  return <div className="support-reply-preview" role="group" aria-label={`Replying to ${text(author)}`} data-closing={closing || undefined}>
    <Reply size={15} aria-hidden="true" />
    <span className="support-reply-preview-copy"><strong>Replying to {text(author)}</strong><span>{quote.image && <ImageIcon size={13} aria-hidden="true" />}{body ? <OriginalText>{body}</OriginalText> : 'Image'}</span></span>
    {quote.image && <img className="support-quote-thumb" src={quote.image.url} alt="" loading="lazy" decoding="async" />}
    <button type="button" className="support-reply-cancel" onClick={onCancel} aria-label="Cancel reply" data-tip="Cancel reply" data-tip-key="Esc" disabled={closing}><X size={15} aria-hidden="true" /></button>
  </div>;
}

/** Who chose a reaction, in the viewer's words: "You and kineticRouter Support reacted with 👍 Sounds good". */
export function useReactionSummary(names: Record<SupportSender, string>, side: SupportSender) {
  const { text } = useTranslations();
  return (emoji: SupportReactionEmoji, senders: SupportSender[]) => {
    const item = supportReaction(emoji), reaction = `${item.symbol} ${text(item.label)}`;
    const others = senders.filter(sender => sender !== side).map(sender => names[sender]);
    if (senders.includes(side)) return others.length ? `You and ${others.join(', ')} reacted with ${reaction}` : `You reacted with ${reaction}`;
    return `${others.join(', ')} reacted with ${reaction}`;
  };
}

/** Badge-style emoji counts under a bubble. Selecting one adds or removes your reaction. */
export function SupportReactionBar({ reactions, side, names, readOnly, adding, onToggle, onAdd }: {
  reactions: SupportReaction[]; side: SupportSender; names: Record<SupportSender, string>; readOnly: boolean; adding: boolean;
  onToggle(emoji: SupportReactionEmoji, active: boolean): void; onAdd(anchor: HTMLElement): void;
}) {
  const summary = useReactionSummary(names, side);
  const groups = groupSupportReactions(reactions);
  if (!groups.length) return null;
  return <div className="support-reactions" role="group" aria-label="Reactions">
    {groups.map(({ emoji, senders }) => {
      const mine = senders.includes(side), tip = summary(emoji, senders);
      return <button key={emoji} type="button" className="support-reaction" aria-pressed={mine} disabled={readOnly} aria-label={tip} data-tip={tip} onClick={() => onToggle(emoji, !mine)}>
        <span className="support-emoji" aria-hidden="true">{supportReaction(emoji).symbol}</span><span aria-hidden="true">{senders.length}</span>
      </button>;
    })}
    {!readOnly && <button type="button" className="support-reaction-add" aria-label="Add reaction" data-tip="Add reaction" aria-haspopup="dialog" aria-expanded={adding} onClick={event => onAdd(event.currentTarget)}><SmilePlus size={14} aria-hidden="true" /></button>}
  </div>;
}

/**
 * Six emoji in one row, with the name of the one you point at below. It opens
 * above the button that opened it, or below when there is no room above.
 */
export function SupportReactionPicker({ anchor, own, selected, closing, panelRef, onSelect, onClose }: {
  anchor: HTMLElement; own: boolean; selected: ReadonlySet<SupportReactionEmoji>; closing: boolean; panelRef?: RefObject<HTMLDivElement | null>;
  onSelect(emoji: SupportReactionEmoji, active: boolean, keyboard: boolean): void; onClose(restoreFocus: boolean): void;
}) {
  const { text } = useTranslations();
  const ownPanel = useRef<HTMLDivElement>(null);
  const panel = panelRef ?? ownPanel;
  const [hovered, setHovered] = useState<SupportReactionEmoji>();
  const [position, setPosition] = useState<{ top: number; left: number; origin: string }>();
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node || closing) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect(), size = node.getBoundingClientRect();
      const left = Math.min(Math.max(8, own ? rect.right - size.width : rect.left - 4), window.innerWidth - size.width - 8);
      const above = rect.top - size.height - 6 >= 8;
      setPosition({ top: above ? rect.top - size.height - 6 : rect.bottom + 6, left, origin: `${above ? 'bottom' : 'top'} ${own ? 'right' : 'left'}` });
    };
    place();
    if (!node.contains(document.activeElement)) (node.querySelector<HTMLButtonElement>('[aria-pressed=true]') ?? node.querySelector<HTMLButtonElement>('button'))?.focus({ preventScroll: true });
  }, [anchor, own, closing]);
  useEffect(() => {
    if (closing) return;
    const outside = (event: PointerEvent) => { const target = event.target as Node; if (!panel.current?.contains(target) && !anchor.contains(target)) onClose(false); };
    const moved = () => onClose(false);
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', moved);
    // Any scroll moves the button away from the panel, so close rather than drift.
    document.addEventListener('scroll', moved, true);
    return () => { document.removeEventListener('pointerdown', outside, true); window.removeEventListener('resize', moved); document.removeEventListener('scroll', moved, true); };
  }, [anchor, closing, onClose]);
  function keyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const options = [...(panel.current?.querySelectorAll<HTMLButtonElement>('.support-reaction-option') ?? [])];
    const index = options.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (next: number) => { event.preventDefault(); options[(next + options.length) % options.length]?.focus(); };
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); }
    else if (event.key === 'ArrowRight') focus(index + 1);
    else if (event.key === 'ArrowLeft') focus(index - 1);
    else if (event.key === 'Home') focus(0);
    else if (event.key === 'End') focus(options.length - 1);
    else if (event.key === 'Tab') onClose(false);
  }
  const shown = hovered ? supportReaction(hovered) : undefined;
  return createPortal(<div ref={panel} className="support-reaction-picker" role="dialog" aria-label="Add reaction" data-closing={closing || undefined} inert={closing || undefined} onKeyDown={keyDown}
    style={{ top: position?.top ?? -9999, left: position?.left ?? -9999, ['--picker-origin' as string]: position?.origin }}>
    <div className="support-reaction-options" role="group" aria-label="Reactions">
      {SUPPORT_REACTIONS.map(item => {
        const pressed = selected.has(item.emoji);
        return <button key={item.emoji} type="button" className="support-reaction-option" aria-pressed={pressed} aria-label={item.label}
          onPointerEnter={() => setHovered(item.emoji)} onFocus={() => setHovered(item.emoji)}
          onClick={event => onSelect(item.emoji, !pressed, event.detail === 0)}>
          <span className="support-emoji" aria-hidden="true">{item.symbol}</span>
        </button>;
      })}
    </div>
    <div className="support-reaction-caption" aria-hidden="true">{shown ? <><strong>{text(shown.label)}</strong>{selected.has(shown.emoji) && <span> · {text('Select to remove')}</span>}</> : text('Add a reaction')}</div>
  </div>, document.body);
}

/**
 * The compact, high-contrast tooltip used across support, for any control in the
 * conversation with a `data-tip`. It appears after a short hover, at once on
 * keyboard focus, and never on touch.
 */
export function SupportActionTooltips() {
  const { text } = useTranslations();
  const [tip, setTip] = useState<{ target: HTMLElement; label: string; key?: string }>();
  const node = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number }>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined, current: HTMLElement | undefined, pressed: HTMLElement | undefined;
    const scope = (target: EventTarget | null) => {
      const element = target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null;
      return element?.closest('.support-conversation, .support-reaction-picker') ? element : undefined;
    };
    const hide = () => { clearTimeout(timer); current = undefined; setTip(undefined); };
    const show = (target: HTMLElement, delay: number) => {
      clearTimeout(timer); current = target;
      // Never cover the picker a button has just opened.
      timer = setTimeout(() => { if (current === target && target.isConnected && target.getAttribute('aria-expanded') !== 'true') setTip({ target, label: target.dataset.tip!, key: target.dataset.tipKey }); }, delay);
    };
    const over = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const target = scope(event.target);
      if (target === current) return;
      // A button just pressed stays quiet until the pointer leaves it.
      if (target && target === pressed) return;
      pressed = undefined;
      if (target) show(target, 450); else hide();
    };
    const down = (event: PointerEvent) => { pressed = scope(event.target); hide(); };
    const focus = (event: FocusEvent) => { const target = scope(event.target); if (target?.matches(':focus-visible')) show(target, 0); };
    document.addEventListener('pointerover', over);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', hide);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('scroll', hide, true);
    return () => {
      hide();
      document.removeEventListener('pointerover', over); document.removeEventListener('focusin', focus); document.removeEventListener('focusout', hide);
      document.removeEventListener('pointerdown', down, true); document.removeEventListener('scroll', hide, true);
    };
  }, []);
  // A label can change while shown, such as Copy becoming Copied.
  useEffect(() => {
    if (!tip) return;
    const observer = new MutationObserver(() => setTip(value => value && value.target.dataset.tip ? { ...value, label: value.target.dataset.tip } : undefined));
    observer.observe(tip.target, { attributes: true, attributeFilter: ['data-tip'] });
    return () => observer.disconnect();
  }, [tip?.target]);
  useLayoutEffect(() => {
    if (!tip || !node.current) { setPosition(undefined); return; }
    const rect = tip.target.getBoundingClientRect(), size = node.current.getBoundingClientRect();
    const top = rect.top - size.height - 6 >= 6 ? rect.top - size.height - 6 : rect.bottom + 6;
    setPosition({ top, left: Math.min(Math.max(6, rect.left + rect.width / 2 - size.width / 2), window.innerWidth - size.width - 6) });
  }, [tip]);
  if (!tip) return null;
  return createPortal(<div ref={node} className="support-action-tooltip" role="tooltip" style={{ top: position?.top ?? -9999, left: position?.left ?? -9999 }}>
    {text(tip.label)}{tip.key && <kbd>{tip.key}</kbd>}
  </div>, document.body);
}
