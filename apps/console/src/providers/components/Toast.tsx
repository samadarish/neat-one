import { useCallback, useState } from 'react';
import type { NotificationTone } from '@kineticrouter/brand-ui';
import { ActionPill, useActionNotice, type ActionNotice } from '../../components/Notifications';
import { Undo2 } from 'lucide-react';
import { useDashboardMode } from '../lib/upstreams';
import { UndoModal } from './UndoModal';

/** A short message after something happened. `undoId`: the change it reports, which can be taken back from the toast. */
export type Notice = ActionNotice;
export type Notify = (message: string, undoId?: string, tone?: NotificationTone) => void;

export function useNotice() {
  const { notice, show, clear } = useActionNotice();
  const notify = useCallback<Notify>((message, undoId, tone) => show(message, tone, undoId), [show]);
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
    <ActionPill notice={notice} className="pd-toast" onClose={onClose}>
      {notice?.undoId && <button type="button" className="kr-pill-action pd-toast-action" disabled={Boolean(off)} title={off}
        onClick={() => {
          setUndoing({ id: notice.undoId!, title: notice.message.split('. ')[0]!.replace(/\.$/, '') });
          onClose();
        }}><Undo2 size={13} /> Undo</button>}
    </ActionPill>
    {undoing && <UndoModal change={undoing} onClose={() => setUndoing(undefined)} onNotice={notify} />}
  </>;
}
