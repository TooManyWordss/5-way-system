import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { localDay, roleName, time } from '../shared/format';
import type { Role } from '../shared/types';
import { Dialog } from '../shared/ui';

// ----- Staff PINs (owner) -----
// Each person's own 4-digit PIN works only for their role. The owner sets or changes it here, switches the
// PIN step for sales and orders on or off, and reads the PIN history: every PIN use, wrong PINs in red.

type Member = { id: number; name: string; role: Role; has_pin: number };

// The PIN is shown once, in a dialog that stays until the owner closes it.
export function PinShown({ shown, onClose }: { shown: { name: string; pin: string } | null; onClose: () => void }) {
  if (!shown) return null;
  return <Dialog title={`PIN for ${shown.name}`} onClose={onClose}>
    <p className="pin-shown">{shown.pin}</p>
    <p className="hint">Give this to {shown.name} privately. It's shown only now. Use Change PIN to make a new one.</p>
    <div className="sheet-actions"><button className="btn primary" onClick={onClose}>Done</button></div>
  </Dialog>;
}

export function usePinAdmin(refresh: () => void, notify: (m: string) => void) {
  const [shown, setShown] = useState<{ name: string; pin: string } | null>(null);
  async function setPin(m: Member) {
    const typed = prompt(`New 4-digit PIN for ${m.name}.\nLeave empty to have one made up.`, '');
    if (typed === null) return;
    if (typed.trim() && !/^\d{4}$/.test(typed.trim())) return notify('A PIN is exactly 4 digits.');
    try {
      setShown(await api(`/api/admin/staff/${m.id}/pin`, { method: 'POST', body: typed.trim() ? { pin: typed.trim() } : {} }));
      refresh();
    } catch (e) { notify((e as Error).message); }
  }
  return { shown, setShown, setPin };
}

export function OrderPinsToggle({ security, refresh, notify }: { security: any; refresh: () => void; notify: (m: string) => void }) {
  const staff: Member[] = security?.staff ?? [];
  const missing = (['pos', 'barista'] as Role[]).filter((r) => !staff.some((m) => m.role === r && m.has_pin));
  async function toggle(on: boolean) {
    try { await api('/api/admin/order-pins', { method: 'POST', body: { on } }); notify(on ? 'Sales and orders now need a staff PIN' : 'Staff PINs are no longer needed for sales'); refresh(); }
    catch (e) { notify((e as Error).message); }
  }
  return <>
    <h3>Staff PINs</h3>
    <p className="hint">Each person's 4-digit PIN only works for their own role: a kitchen PIN can't open the POS, and a barista PIN can't confirm a sale.</p>
    <label className="toggle"><input type="checkbox" checked={!!security?.orderPins} onChange={(e) => void toggle(e.target.checked)}/> Cashier PIN for every sale and tab order · barista PIN to send an order to the cashier</label>
    {security?.orderPins && missing.length > 0 && <p className="hint">Starts for {missing.map((r) => (r === 'pos' ? 'cashiers' : 'baristas')).join(' and ')} once one of them has a PIN.</p>}
  </>;
}

const ACTION: Record<string, string> = {
  'sign-in': 'Signed in', sale: 'Confirmed a sale', 'tab-order': 'Sent a tab order to the kitchen', 'tab-pay': 'Confirmed a tab payment',
  'bar-order': 'Sent an order to the cashier', 'bar-cancel': 'Cancelled a bar order', 'bar-reject': 'Rejected a bar order',
};
const RESULT: Record<string, string> = { ok: 'OK', wrong: 'Wrong PIN', denied: 'Wrong screen' };
const shift = (day: string, n: number) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + n); return localDay(d); };

export function PinHistory() {
  const [date, setDate] = useState<string | null>(null), [data, setData] = useState<any>(null), [person, setPerson] = useState<number | null>(null);
  const load = useCallback(async () => { try { setData(await api(`/api/admin/pin-log${date ? `?date=${date}` : ''}`)); } catch { /* offline */ } }, [date]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const live = () => { if (!date) void load(); };
    window.addEventListener('admin.pin', live);
    return () => window.removeEventListener('admin.pin', live);
  }, [date, load]);
  const go = (next: string | null) => { setDate(next); setPerson(null); };
  const shownDay = data?.date ?? localDay();
  const rows = (data?.entries ?? []).filter((e: any) => person === null || e.staff_id === person);
  return <section className="panel pin-history">
    <h2>PIN history {data && <span className="pill">{data.entries.length} use{data.entries.length === 1 ? '' : 's'}{data.wrong ? ` · ${data.wrong} wrong` : ''}</span>}</h2>
    <p className="hint">Every time a staff PIN was used: signing in, confirming a sale, sending or paying a tab order, sending or cancelling a bar order. Wrong PINs, and PINs used on the wrong screen, are in red. Tap a person to see only theirs.</p>
    <div className="pin-day">
      <button className="btn small" aria-label="Previous day" onClick={() => go(shift(shownDay, -1))}>‹</button>
      <input type="date" aria-label="Day" value={shownDay} onChange={(e) => e.target.value && go(e.target.value)}/>
      <button className="btn small" aria-label="Next day" onClick={() => go(shift(shownDay, 1))}>›</button>
      <button className="btn small" onClick={() => go(null)}>Today</button>
    </div>
    <div className="pin-people">{(data?.people ?? []).map((p: any) => <button type="button" key={p.staff_id} className={`pin-person${person === p.staff_id ? ' on' : ''}`} aria-pressed={person === p.staff_id} onClick={() => setPerson(person === p.staff_id ? null : p.staff_id)}>
      <strong>{p.name}</strong>{roleName[p.role as Role] ?? ''} · {time(p.first_at)}–{time(p.last_at)}<br/>
      {[p.sign_ins && `${p.sign_ins} sign-in${p.sign_ins === 1 ? '' : 's'}`, p.sales && `${p.sales} sale${p.sales === 1 ? '' : 's'}`, p.tab_orders && `${p.tab_orders} tab order${p.tab_orders === 1 ? '' : 's'}`,
        p.bar_orders && `${p.bar_orders} sent to the cashier`, p.denied && `${p.denied} on the wrong screen`].filter(Boolean).join(' · ') || 'no actions'}
    </button>)}</div>
    <div className="table-wrap"><table className="pin-log">
      <thead><tr><th>Time</th><th>Person</th><th>Screen</th><th>What</th><th>Result</th><th>Details</th></tr></thead>
      <tbody>{rows.map((e: any) => <tr key={e.id}>
        <td>{time(e.at)}</td>
        <td>{e.staff_name ? <><strong>{e.staff_name}</strong> <small className="muted">{roleName[e.staff_role as Role] ?? ''}</small></> : <span className="muted">Unknown PIN</span>}</td>
        <td>{roleName[e.screen as Role] ?? e.screen}</td>
        <td>{ACTION[e.action] ?? e.action}</td>
        <td className={`res-${e.result}`}>{RESULT[e.result] ?? e.result}</td>
        <td>{e.detail ?? ''}</td>
      </tr>)}
      {!rows.length && <tr><td colSpan={6} className="empty">No PINs used {shownDay === data?.today ? 'yet today' : 'this day'}</td></tr>}</tbody>
    </table></div>
  </section>;
}
