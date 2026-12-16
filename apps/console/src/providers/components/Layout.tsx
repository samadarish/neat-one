import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Check, Copy, ExternalLink, Info, Lock, Search, X } from 'lucide-react';
import { UpstreamIconById } from './UpstreamIcon';
import { reportNotes } from '../lib/upstreams';
import { dateTime, relative } from '../lib/format';

/**
 * The pieces every provider page is laid out with, so each one reads the same
 * way: a second-level switch, a strip of facts, a toolbar, an on/off switch.
 */

/** The views inside one section, as a segmented switch. Filters in the address (?window=, ?provider=) carry over. */
export function SubNav({ label, items }: { label: string; items: Array<{ to: string; label: string; active: boolean; count?: number; tone?: 'danger' | 'warning' }> }) {
  const { search } = useLocation();
  return <nav className="pd-subnav" aria-label={label}>
    {items.map(item => <Link key={item.to} to={{ pathname: item.to, search }} className={item.active ? 'active' : ''} aria-current={item.active ? 'page' : undefined}>
      {item.label}{item.count !== undefined && <span className={`pd-subnav-count${item.tone ? ` ${item.tone}` : ''}`}>{item.count}</span>}
    </Link>)}
  </nav>;
}

/** Facts about one thing (a provider, your Sub2API) side by side in one card. */
export function FactStrip({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`card pd-facts ${className}`}>{children}</div>;
}

/** One fact: what it is, its value, a line of detail, and where to change it when it can be changed. */
export function Fact({ label, value, helper, action, title, wide = false }: { label: string; value: ReactNode; helper?: ReactNode; action?: ReactNode; title?: string; wide?: boolean }) {
  return <div className={`pd-fact${wide ? ' wide' : ''}`}>
    <span className="pd-fact-label">{label}{action}</span>
    <strong>{value}</strong>
    {helper && <small title={title}>{helper}</small>}
  </div>;
}

/** An address as a link that opens in a new tab: HTTP(S) only, without embedded credentials. */
export function openHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try { const parsed = new URL(url); return !parsed.username && !parsed.password && (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.href : null; } catch { return null; }
}

/**
 * A provider's address (panel, website, API address) that opens in a new tab
 * (asked for on 12 Dec 2026), with a small arrow saying so. The click stays
 * out of the card or row it sits in; `noopener` keeps the panel's page from
 * reaching back into the console.
 */
export function OpenLink({ url, children }: { url: string | null | undefined; children?: ReactNode }) {
  const href = openHref(url);
  if (!href) return <>{url ? 'Invalid address' : children}</>;
  return <a className="pd-open-link" href={href} target="_blank" rel="noopener noreferrer" title={`Open ${href} in a new tab`} onClick={event => event.stopPropagation()}>
    {children ?? url}<ExternalLink size={12} aria-hidden="true" />
  </a>;
}

/**
 * Copies a model name, for typing it into Sub2API or a panel (12 Dec 2026).
 * Shown when the row is pointed at or the button has focus; says Copied for a
 * moment. The click stays out of the row it sits in.
 */
export function CopyButton({ text }: { text: string }) {
  const [result, setResult] = useState<'copied' | 'manual'>();
  const manual = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (result === 'manual') manual.current?.select();
    if (result !== 'copied') return;
    const timer = window.setTimeout(() => setResult(undefined), 1500);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setResult('copied');
    } catch {
      setResult('manual');
    }
  };
  if (result === 'manual') return <input ref={manual} className="pd-copy-manual" readOnly value={text} aria-label="Copy manually" title="Press Ctrl+C or ⌘C to copy"
    onFocus={event => event.target.select()} onClick={event => event.stopPropagation()} onBlur={() => setResult(undefined)}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setResult(undefined); } }} />;
  const label = result ? 'Copied' : `Copy ${text}`;
  return <button type="button" className={`pd-copy${result ? ' copied' : ''}`} aria-label={label} title={label}
    onClick={event => { event.stopPropagation(); void copy(); }}>
    {result ? <Check size={12} /> : <Copy size={12} />}
    {result && <span className="sr-only" role="status">Copied {text}</span>}
  </button>;
}

/** Escape clears the query before it can dismiss a dialog. Keep the surrounding filters intact. */
export function SearchField({ value, onChange, label, placeholder = label, count, dialog = false, className = '' }: {
  value: string; onChange(value: string): void; label: string; placeholder?: string; count?: number; dialog?: boolean; className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const clear = () => { onChange(''); input.current?.focus(); };
  return <div className={`search-field pd-search ${className}`}>
    <Search size={15} aria-hidden="true" />
    <input ref={input} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} aria-label={label}
      autoComplete="off" spellCheck={false} aria-keyshortcuts={dialog ? undefined : '/'} title={dialog ? undefined : 'Press / to search'}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !value || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        clear();
      }} />
    {count !== undefined && <span role="status" aria-atomic="true" className="pd-search-count">{value.trim() && <>{count.toLocaleString('en-US')}<span className="sr-only"> {count === 1 ? 'match' : 'matches'}</span></>}</span>}
    {value ? <button className="pd-search-clear" type="button" onClick={clear} aria-label="Clear search" title="Clear search (Esc)"><X size={14} /></button>
      : !dialog && <kbd className="pd-kbd" aria-hidden="true">/</kbd>}
  </div>;
}

/** Filters and view options above a table, inside its card. `end` items sit on the right. */
export function Toolbar({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return <div className="pd-toolbar"><div className="pd-toolbar-main">{children}</div>{end && <div className="pd-toolbar-end">{end}</div>}</div>;
}

/** On or off. Used wherever a choice is a plain yes or no. */
export function Switch({ checked, onChange, label, disabled = false }: { checked: boolean; onChange(next: boolean): void; label: string; disabled?: boolean }) {
  return <button type="button" className={`key-switch${checked ? ' active' : ''}`} role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
    onClick={event => { event.stopPropagation(); onChange(!checked); }}><span /></button>;
}

export type Role = 'off' | 'backup' | 'on';
const roleLabels: Record<Role, string> = { off: 'Off', backup: 'Backup', on: 'On' };

/**
 * Off, backup or on, for one provider on one model. Used where a plain switch
 * is not enough: a backup takes traffic when every provider that is on is full
 * or unavailable (Sub2API sends the overflow of busy routed accounts to the
 * rest of the group). `noBackup` says why a backup cannot be chosen here.
 */
export function RoleSwitch({ value, onChange, label, noBackup, disabled = false }: { value: Role; onChange(next: Role): void; label: string; noBackup?: string; disabled?: boolean }) {
  return <span className="pd-role" role="radiogroup" aria-label={label} onClick={event => event.stopPropagation()}>
    {(['off', 'backup', 'on'] as const).map(role => <button key={role} type="button" role="radio" aria-checked={value === role} className={`${role}${value === role ? ' active' : ''}`}
      disabled={disabled || (role === 'backup' && Boolean(noBackup))} title={role === 'backup' ? noBackup ?? 'Used when every provider that is on is full or unavailable' : undefined}
      onClick={() => onChange(role)}>{roleLabels[role]}</button>)}
  </span>;
}

/** A provider and one of its groups, written the same way everywhere: icon, name, group. */
export function ProviderGroupName({ upstreamId, upstreamName, group, size = 14, to }: { upstreamId: string; upstreamName: string; group?: string | null; size?: number; to?: string }) {
  const body = <><UpstreamIconById id={upstreamId} name={upstreamName} size={size} /><span className="pd-pg-name">{upstreamName}</span>{group && <span className="pd-group">{group}</span>}</>;
  return to ? <Link className="pd-pg" to={to}>{body}</Link> : <span className="pd-pg">{body}</span>;
}

/** The note under a table that says where its numbers come from. */
export function SourceLine({ children }: { children: ReactNode }) {
  return <p className="pd-hint pd-source-line">{children}</p>;
}

/** “read 3 min ago”, the exact time on hover: when the data from your Sub2API behind a page was read. */
export function ReadAt({ at }: { at: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, []);
  return <time className="pd-read-at" dateTime={at} title={dateTime(at)}>read {relative(at, now)}</time>;
}

/** Titles for the note kinds the server sends (contract OwnReadNote); any other kind shows its text only. */
const noteTitles: Record<string, string> = {
  ops_monitoring_off: 'Ops monitoring is off on your Sub2API',
  bounded_read: 'Only the latest requests were read',
  usage_capped: 'Only the latest requests were read',
  failures_capped: 'Only the latest failed requests were read',
  retried_capped: 'Only the latest provider failures were read',
  retried_off: 'Retried provider failures could not be read',
  no_failures: 'No failed requests reported',
};

/** What a report says about how it was read (ops monitoring off, a bounded read), above its numbers. */
export function ReportNotes({ report }: { report: unknown }) {
  const notes = reportNotes(report);
  if (!notes.length) return null;
  return <div className="pd-report-notes">{notes.map(note => <div key={`${note.kind}\u0000${note.text}`} className="pd-banner pd-banner-brand" role="note">
    <Info size={16} />
    <div>{noteTitles[note.kind] && <strong>{noteTitles[note.kind]}</strong>}<span>{note.text}</span></div>
  </div>)}</div>;
}

/** Why a control is switched off, beside it. Nothing while changes work. */
export function WritesOffNote({ reason }: { reason?: string }) {
  if (!reason) return null;
  return <p className="pd-hint pd-writes-off" role="note"><Lock size={13} aria-hidden="true" /> {reason}</p>;
}
