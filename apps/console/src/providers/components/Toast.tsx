import { useCallback, useEffect, useRef, useState } from 'react';
import { Undo2 } from 'lucide-react';
import { useDashboardMode } from '../lib/upstreams';
import { UndoModal } from './UndoModal';

/** A short message after something happened. `undoId`: the change it reports, which can be taken back from the toast. */
export type Notice = { message: string; undoId?: string };
export type Notify = (message: string, undoId?: string) => void;

/** One toast at a time. It leaves by itself: after 4 seconds, or 10 when it offers an undo. */
export function useNotice() {
  const [notice, setNotice] = useState<Notice>();
  const timer = useRef<number>(undefined);
  const clear = useCallback(() => { window.clearTimeout(timer.current); setNotice(undefined); }, []);
  const notify = useCallback<Notify>((message, undoId) => {
    window.clearTimeout(timer.current);
    setNotice({ message, undoId });
    timer.current = window.setTimeout(() => setNotice(undefined), undoId ? 10_000 : 4_000);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { notice, notify, clear };
}

/**
 * The toast. Its Undo opens the undo preview (what will be sent, what it
 * would overwrite); it never undoes straight away. The preview stays open
 * after the toast has gone.
 */
export function Toast({ notice, notify, onClose }: { notice?: Notice; notify: Notify; onClose(): void }) {
  const { offFor } = useDashboardMode();
  const off = offFor();
  const [undoing, setUndoing] = useState<{ id: string; title: string }>();
  return <>
    {notice && <div className="toast pd-toast" role="status">
      <span>{notice.message}</span>
      {notice.undoId && <button className="pd-toast-action" disabled={Boolean(off)} title={off} onClick={() => { setUndoing({ id: notice.undoId!, title: notice.message.split('. ')[0]!.replace(/\.$/, '') }); onClose(); }}><Undo2 size={13} /> Undo</button>}
      <button className="pd-toast-close" onClick={onClose} aria-label="Dismiss">×</button>
    </div>}
    {undoing && <UndoModal change={undoing} onClose={() => setUndoing(undefined)} onNotice={notify} />}
  </>;
}
