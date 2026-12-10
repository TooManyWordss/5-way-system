import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { dateLabel, money, time } from '../shared/format';
import { chime } from '../shared/sound';
import { STORE_NAME } from '../shared/store';
import { Dialog } from '../shared/ui';

// ---------- For everyone with admin access: the cashier changed the menu ----------
// Each item the till adds and each price it changes pops up here until this login presses "Got it".
type Change = { id: number; kind: 'added' | 'price'; item_name: string; category: string; old_cents: number | null; new_cents: number; at: string; staff_name: string | null; seen: boolean };
export const describeChange = (c: Change) => c.kind === 'added' ? `added ${c.item_name} (${c.category}) at ${money(c.new_cents)}` : `changed ${c.item_name} from ${money(c.old_cents ?? 0)} to ${money(c.new_cents)}`;

export function TillMenuAlert() {
  const [changes, setChanges] = useState<Change[]>([]), [busy, setBusy] = useState(false);
  const load = useCallback(async (live = false) => {
    try {
      const d = await api<{ changes: Change[] }>('/api/admin/menu-changes'), unseen = d.changes.filter((c) => !c.seen);
      setChanges((before) => {
        if (live && unseen.length > before.length) {
          chime([660, 880, 660], 0.3);
          const c = unseen[0];
          if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification(`${STORE_NAME} · menu changed at the till`, { body: `${c.staff_name ?? 'The cashier'} ${describeChange(c)}` });
        }
        return unseen;
      });
    } catch { /* try later */ }
  }, []);
  useEffect(() => { void load(); const live = () => void load(true); window.addEventListener('menutill.live', live); return () => window.removeEventListener('menutill.live', live); }, [load]);
  async function seen() { setBusy(true); try { await api('/api/admin/menu-changes/seen', { method: 'POST', body: {} }); setChanges([]); } catch { /* shows again later */ } finally { setBusy(false); } }
  if (!changes.length) return null;
  return <Dialog title="The menu was changed at the till" onClose={() => void seen()}>
    <ul className="till-menu-changes">{changes.map((c) => <li key={c.id}><strong>{c.staff_name ?? 'The cashier'}</strong> {describeChange(c)}<small className="muted"> · {dateLabel(new Date(c.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }))} {time(c.at)}</small></li>)}</ul>
    <p className="hint">The till can’t change these prices again for 48 hours. You can still change them in Tables &amp; menu.</p>
    <div className="sheet-actions"><button className="btn primary" disabled={busy} onClick={() => void seen()}>Got it</button></div>
  </Dialog>;
}
