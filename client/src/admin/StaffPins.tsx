import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { localDay, roleName, time, todayDate } from '../shared/format';
import type { Role } from '../shared/types';

// ----- PIN history (owner) -----
// Every use of a staff code: signing in, ringing up or sending an order, billing out, changing stock. Wrong
// codes, and codes typed on another role's screen, are in red. A code only works for its owner's role.

const ACTION: Record<string, string> = {
  'sign-in': 'Signed in', 'ring up an order': 'Rang up an order', 'bill out': 'Billed out (took payment)',
  'send an order': 'Sent an order', 'ask for the bill': 'Asked for the bill', 'change stock': 'Changed stock', check: 'Checked their code',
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
  const shownDay = data?.date ?? todayDate();
  const rows = (data?.entries ?? []).filter((e: any) => person === null || e.staff_id === person);
  return <section className="panel pin-history">
    <h2>PIN history {data && <span className="pill">{data.entries.length} use{data.entries.length === 1 ? '' : 's'}{data.wrong ? ` · ${data.wrong} wrong` : ''}</span>}</h2>
    <p className="hint">Every time a staff code was used: signing in, ringing up or sending an order, billing out, changing stock. Wrong codes, and codes used on the wrong screen, are in red. Tap a person to see only theirs.</p>
    <div className="pin-day">
      <button className="btn small" aria-label="Previous day" onClick={() => go(shift(shownDay, -1))}>‹</button>
      <input type="date" aria-label="Day" value={shownDay} onChange={(e) => e.target.value && go(e.target.value)}/>
      <button className="btn small" aria-label="Next day" onClick={() => go(shift(shownDay, 1))}>›</button>
      <button className="btn small" onClick={() => go(null)}>Today</button>
    </div>
    <div className="pin-people">{(data?.people ?? []).map((p: any) => <button type="button" key={p.staff_id} className={`pin-person${person === p.staff_id ? ' on' : ''}`} aria-pressed={person === p.staff_id} onClick={() => setPerson(person === p.staff_id ? null : p.staff_id)}>
      <strong>{p.name}</strong>{roleName[p.role as Role] ?? ''} · {time(p.first_at)}–{time(p.last_at)}<br/>
      {[p.sign_ins && `${p.sign_ins} sign-in${p.sign_ins === 1 ? '' : 's'}`, p.sales && `${p.sales} sale${p.sales === 1 ? '' : 's'}`, p.orders_sent && `${p.orders_sent} order${p.orders_sent === 1 ? '' : 's'} sent`,
        p.stock && `${p.stock} stock change${p.stock === 1 ? '' : 's'}`, p.denied && `${p.denied} on the wrong screen`].filter(Boolean).join(' · ') || 'no actions'}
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
