import type { ButtonHTMLAttributes, HTMLAttributes, PropsWithChildren, ReactNode } from 'react';
import { AlertCircle, LoaderCircle, SearchX } from 'lucide-react';
import { useTweenedFigure } from '../lib/motion';

export function Button({ className = '', variant = 'primary', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' }) {
  return <button className={`button button-${variant} ${className}`} {...props} />;
}

export function Card({ className = '', ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={`card ${className}`} {...props} />;
}

export function PageHeader({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return <header className="page-header"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{action && <div>{action}</div>}</header>;
}

export function Badge({ children, tone = 'neutral' }: PropsWithChildren<{ tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info' }>) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export type LoadingShape = 'table' | 'cards' | 'panels' | 'chart' | 'form' | 'list' | 'thread';
const count = (length: number) => Array.from({ length }, (_, index) => index);
const bar = (width: string, key?: number) => <span className="skeleton" style={{ width }} key={key} />;
const placeholders: Record<LoadingShape, () => ReactNode> = {
  table: () => count(7).map(row => <div key={row}>{['62%', '78%', '48%', '56%', '40%'].map((width, cell) => bar(width, cell))}</div>),
  cards: () => count(4).map(card => <div key={card}>{bar('44%')}{bar('68%')}{bar('52%')}</div>),
  // Two wide cards per row, each with a header line, as on Channel Status and Subscriptions.
  panels: () => count(4).map(panel => <div key={panel}><div><span className="skeleton" /><div>{bar('48%')}{bar('30%')}</div></div>{bar('100%')}{bar('82%')}{bar('64%')}</div>),
  chart: () => <span className="skeleton" />,
  form: () => <>{count(4).map(field => <div key={field}>{bar('26%')}<span className="skeleton" /></div>)}{bar('112px')}</>,
  list: () => count(5).map(row => <div key={row}><span className="skeleton" /><div>{bar('46%')}{bar('72%')}</div></div>),
  thread: () => ['58%', '42%', '66%', '36%'].map((width, message) => <span className="skeleton" style={{ width }} key={message} />),
};

/**
 * With a `shape`, the wait is drawn as placeholders in the outline of what is
 * loading, so the page does not jump when the content arrives. Without one it
 * is a spinner, for moments when there is no layout to mirror yet.
 */
export function LoadingState({ label = 'Loading', shape }: { label?: string; shape?: LoadingShape }) {
  if (!shape) return <div className="state-panel"><LoaderCircle className="spin" size={22} /><span>{label}</span></div>;
  return <div className={`loading-skeleton loading-${shape}`} role="status" aria-busy="true"><span className="sr-only">{label}</span>{placeholders[shape]()}</div>;
}

export function EmptyState({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="empty-state"><span className="empty-icon"><SearchX size={22} /></span><h3>{title}</h3><p>{description}</p>{action}</div>;
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = error instanceof Error ? error.message : 'Something went wrong.';
  return <div className="error-state"><AlertCircle size={22} /><div><strong>Couldn’t load this page</strong><p>{message}</p></div>{retry && <Button variant="secondary" onClick={retry}>Try again</Button>}</div>;
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <span className={`skeleton ${className}`} aria-hidden="true" />;
}

export function StatCard({ label, value, helper, icon }: { label: string; value: ReactNode; helper?: string; icon: ReactNode }) {
  return <Card className="stat-card"><div className="stat-icon">{icon}</div><div><span className="stat-label">{label}</span><strong>{typeof value === 'string' ? <TweenedFigure text={value} /> : value}</strong>{helper && <small>{helper}</small>}</div></Card>;
}

/** A formatted figure that glides to its new value when it changes. */
export function TweenedFigure({ text, countUp = false }: { text: string; countUp?: boolean }) {
  return <>{useTweenedFigure(text, countUp)}</>;
}
