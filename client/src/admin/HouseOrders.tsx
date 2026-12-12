import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../shared/api';
import { dateLabel, money, time } from '../shared/format';
import { HOUSE_STATUS, houseItems, type HouseOrder } from '../shared/house';
import { chime } from '../shared/sound';
import { STORE_NAME } from '../shared/store';
import { Dialog, Panel } from '../shared/ui';

// ---------- On the house: the approvers' page, and the pop-up on any other page ----------
export type HouseData = { me: number | null; approvers: { id: number; name: string }[]; orders: HouseOrder[] };
// The requests still waiting for this admin's own answer.
const waitingFor = (d: HouseData | null) => (d?.orders ?? []).filter((o) => o.status === 'pending' && o.approvers.some((a) => a.id === d!.me && !a.decision));

export function useHouse(enabled: boolean) {
  const [data, setData] = useState<HouseData | null>(null), known = useRef<Set<number> | null>(null);
  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const d = await api<HouseData>('/api/admin/house'), waiting = waitingFor(d), fresh = waiting.find((o) => known.current && !known.current.has(o.id));
      if (fresh) {
        chime([660, 880, 660, 880], 0.3);
        if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification(`${STORE_NAME} · On the house: your approval`, { body: `${fresh.table_name} · ${houseItems(fresh)}` });
      }
      known.current = new Set(waiting.map((o) => o.id)); setData(d);
    } catch { /* try later */ }
  }, [enabled]);
  useEffect(() => { void load(); const live = () => void load(), poll = setInterval(live, 60_000); window.addEventListener('house.live', live); return () => { clearInterval(poll); window.removeEventListener('house.live', live); }; }, [load]);
  return { data, waiting: waitingFor(data), load };
}
type House = ReturnType<typeof useHouse>;

function Answer({ order, house, notify }: { order: HouseOrder; house: House; notify: (t: string) => void }) {
  const [busy, setBusy] = useState(false);
  async function answer(decision: 'approve' | 'decline') {
    setBusy(true);
    try {
      const r = await api<HouseOrder>(`/api/admin/house/${order.id}`, { method: 'POST', body: { decision } });
      notify(r.status === 'approved' ? `${r.label} approved · it prints at the cashier` : `${r.label} declined`);
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); void house.load(); }
  }
  return <div className="sheet-actions"><button className="btn danger-outline" disabled={busy} onClick={() => void answer('decline')}>Decline</button><button className="btn primary" disabled={busy} onClick={() => void answer('approve')}>Approve</button></div>;
}
function Details({ o }: { o: HouseOrder }) {
  return <>
    <p className="hint">Asked by {o.requested_by ?? 'the cashier'} · {time(o.requested_at)}{o.guests ? ` · ${o.guests} guest${o.guests === 1 ? '' : 's'}` : ''} · menu value {money(o.value_cents)}</p>
    <ul className="house-items">{o.items.map((i, n) => <li key={n}><strong>{i.qty} ×</strong> {i.name}{i.note && <small>{i.note}</small>}</li>)}</ul>
    <p className="house-people">{o.approvers.map((a) => <span key={a.id} className={`pill ${a.decision === 'approve' ? 'ready' : a.decision === 'decline' ? 'void' : 'wait'}`}>{a.decision === 'approve' ? '✓' : a.decision === 'decline' ? '✕' : '…'} {a.name}</span>)}</p>
  </>;
}

export function HousePage({ house, notify }: { house: House; notify: (t: string) => void }) {
  const d = house.data, pending = d?.orders.filter((o) => o.status === 'pending') ?? [], done = d?.orders.filter((o) => o.status !== 'pending') ?? [];
  return <>
    <Panel title="On the house · waiting">
      <p className="hint">{d?.approvers.length ? `${d.approvers.map((a) => a.name).join(' or ')} can approve; one is enough. ` : 'No one is set to approve yet: the Developer ticks it under Admin accounts. '}Approved orders print at the cashier and take their ingredients out of the inventory. They never count as sales.</p>
      {!pending.length ? <p className="empty">Nothing is waiting.</p> : <div className="house-list">{pending.map((o) => <article className="house-card" key={o.id}><h3>{o.table_name} <span className="muted">{o.label}</span></h3><Details o={o} />{house.waiting.some((w) => w.id === o.id) && <Answer order={o} house={house} notify={notify} />}</article>)}</div>}
    </Panel>
    <Panel title="Last 30 days">
      {!done.length ? <p className="empty">None yet.</p> : <ul className="house-done">{done.map((o) => <li key={o.id}><span><strong>{o.label} · {o.table_name}</strong> <span className={`pill ${o.status === 'approved' ? 'ready' : 'void'}`}>{HOUSE_STATUS[o.status]}</span></span><span>{houseItems(o)}</span><small className="muted">{dateLabel(new Date(o.requested_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }))} {time(o.requested_at)} · {o.requested_by ?? 'Cashier'} · menu value {money(o.value_cents)}{o.approvers.length ? ` · ${o.approvers.map((a) => `${a.decision === 'approve' ? '✓' : '✕'} ${a.name}`).join(', ')}` : ''}</small></li>)}</ul>}
    </Panel>
  </>;
}

// Pops up wherever the approver is in the panel. "Later" leaves it on the On the house page.
export function HouseAlert({ house, hidden, notify }: { house: House; hidden: boolean; notify: (t: string) => void }) {
  const [later, setLater] = useState<number[]>([]), o = house.waiting.filter((x) => !later.includes(x.id)).at(-1);
  if (hidden || !o) return null;
  return <Dialog title={`On the house · ${o.table_name}`} onClose={() => setLater((l) => [...l, o.id])}><Details o={o} /><Answer key={o.id} order={o} house={house} notify={notify} /><button className="link" onClick={() => setLater((l) => [...l, o.id])}>Later</button></Dialog>;
}
