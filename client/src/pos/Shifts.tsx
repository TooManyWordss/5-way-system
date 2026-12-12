import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../shared/api';
import { money, time } from '../shared/format';
import type { Order } from '../shared/types';
import { Dialog, Metric, Panel, Table } from '../shared/ui';
import { paymentLabel } from '../../../dining-domain.js';

// ---------- Cashier shifts on the Today panel ----------
// The figures at the top are the current shift's: they start at ₱0 when the last cashier ends their shift. Below,
// the whole day's total, and each shift's report with its orders. See server/shifts/routes.js.
export type Shift = { name: string; start: string; opened_at: string; end: string | null; current: boolean; ended_by: string | null; cashiers: string[]; revenue_cents: number; cash_cents: number; card_cents: number; qr_cents: number; order_count: number; void_count: number; void_cents: number; open_cents: number; orders: Order[]; minutes: number };
export type ShiftDay = { date: string; today: boolean; shifts: Shift[]; day: { revenue_cents: number; cash_cents: number; card_cents: number; qr_cents: number; order_count: number; void_count: number; void_cents: number } };
const receipt = (o: Order) => o.receipt_label ?? (o.station === 'barista' ? `B-${String(o.receipt_no).padStart(4, '0')}` : String(o.receipt_no));
const hours = (m: number) => m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;

export function ShiftsPanel({ signed, notify, canEnd }: { signed: (title: string, label: string, run: (code: string) => void) => void; notify: (text: string) => void; canEnd: boolean }) {
  const [data, setData] = useState<ShiftDay | null>(null), [confirm, setConfirm] = useState(false);
  const load = useCallback(async () => { try { setData(await api<ShiftDay>('/api/pos/shifts')); } catch (e) { notify((e as Error).message); } }, [notify]);
  useEffect(() => { void load(); const live = () => void load(); window.addEventListener('shift.live', live); const poll = setInterval(live, 60_000); return () => { window.removeEventListener('shift.live', live); clearInterval(poll); }; }, [load]);
  const now = data?.shifts.find((s) => s.current) ?? null;
  const sold = useMemo(() => itemsSold(now?.orders ?? []), [now]);
  function end() {
    setConfirm(false);
    signed(`End the ${now?.name.toLowerCase() ?? ''} shift`, 'End my shift', async (code) => {
      try { const r = await api<{ ended: Shift }>('/api/pos/shifts/end', { method: 'POST', body: code ? { staffCode: code } : {} }); notify(`${r.ended.name} shift ended · ${money(r.ended.revenue_cents)} · the new shift starts at ₱0`); void load(); }
      catch (e) { notify((e as Error).message); }
    });
  }
  if (!data) return <div className="today"><p className="hint">Loading…</p></div>;
  return <div className="today">
    <div className="shift-now-head"><h2>{now ? `${now.name} shift` : 'This shift'}<span className="hint"> · since {now ? time(now.opened_at) : '—'}{now?.cashiers.length ? ` · ${now.cashiers.join(', ')}` : ''}</span></h2>{canEnd && now && <button className="btn primary" onClick={() => setConfirm(true)}>End my shift</button>}</div>
    <div className="tiles">
      <Metric label="Sales this shift" value={money(now?.revenue_cents ?? 0)} />
      <Metric label="Orders" value={now?.order_count ?? 0} />
      <Metric label="Cash · Card · QR" value={<span className="pay-split">{money(now?.cash_cents ?? 0)} · {money(now?.card_cents ?? 0)} · {money(now?.qr_cents ?? 0)}</span>} />
      <Metric label="Voided" value={`${now?.void_count ?? 0} · ${money(now?.void_cents ?? 0)}`} />
      <Metric label="Whole day" value={money(data.day.revenue_cents)} note={`${data.day.order_count} orders · ${data.shifts.length} shift${data.shifts.length === 1 ? '' : 's'}`} />
    </div>
    <ShiftList shifts={data.shifts} title="Today’s shifts" />
    <Panel title="Sold this shift"><Table headers={['Item', 'Qty', 'Sales']}>{sold.map((i) => <tr key={i.name}><td>{i.name}</td><td className="num">{i.qty}</td><td className="num">{money(i.revenue_cents)}</td></tr>)}</Table>{!sold.length && <p className="hint">Nothing sold yet this shift.</p>}</Panel>
    {confirm && now && <Dialog title={`End the ${now.name.toLowerCase()} shift?`} onClose={() => setConfirm(false)}>
      <p className="confirm-text">This shift: <strong>{money(now.revenue_cents)}</strong> from {now.order_count} order{now.order_count === 1 ? '' : 's'} · cash {money(now.cash_cents)} · card {money(now.card_cents)} · QR {money(now.qr_cents)}</p>
      {now.open_cents > 0 && <p className="status warn">{money(now.open_cents)} is still on open tables ordered this shift. It counts in this shift once they pay.</p>}
      <p className="hint">The shift’s report is kept on the Today panel and for the owner. The next sale starts a new shift at ₱0.</p>
      <div className="sheet-actions"><button className="btn big" onClick={() => setConfirm(false)}>Not yet</button><button className="btn primary big" onClick={end}>End my shift</button></div>
    </Dialog>}
  </div>;
}

function itemsSold(orders: Order[]) {
  const map = new Map<string, { name: string; qty: number; revenue_cents: number }>();
  for (const o of orders.filter((x) => x.status === 'paid')) for (const i of o.items) { const name = i.name ?? 'Item', r = map.get(name) ?? { name, qty: 0, revenue_cents: 0 }; r.qty += i.qty; r.revenue_cents += i.qty * (i.unit_price_cents ?? 0); map.set(name, r); }
  return [...map.values()].sort((a, b) => b.qty - a.qty || b.revenue_cents - a.revenue_cents);
}

// Each shift's report; tap one to see its orders. Used on the till and in the owner panel.
export function ShiftList({ shifts, title }: { shifts: Shift[]; title: string }) {
  const [open, setOpen] = useState<number | null>(null);
  return <Panel title={title}>
    {!shifts.length ? <p className="hint">No shifts on this day.</p> : <Table headers={['Shift', 'Time', 'Taken by', 'Sales', 'Cash', 'Card', 'QR', 'Orders', 'Voided', '']}>
      {shifts.map((s, n) => <Fragment key={s.start}>
        <tr className={s.current ? 'shift-current' : ''}>
          <td><strong>{s.name}</strong>{s.current && <span className="pill ready">Now</span>}</td>
          <td>{time(s.opened_at)} – {s.end ? time(s.end) : s.current ? 'now' : 'not ended'}<small className="muted"> · {hours(s.minutes)}</small></td>
          <td>{s.cashiers.join(', ') || '—'}{s.ended_by && <small className="muted"> · ended by {s.ended_by}</small>}</td>
          <td className="num"><strong>{money(s.revenue_cents)}</strong></td><td className="num">{money(s.cash_cents)}</td><td className="num">{money(s.card_cents)}</td><td className="num">{money(s.qr_cents)}</td>
          <td className="num">{s.order_count}</td><td className="num">{s.void_count ? `${s.void_count} · ${money(s.void_cents)}` : '—'}</td>
          <td className="row-actions"><button className="btn small" onClick={() => setOpen(open === n ? null : n)}>{open === n ? 'Hide' : 'Orders'}</button></td>
        </tr>
        {open === n && <tr className="detail"><td colSpan={10}>{s.orders.length ? <ul className="shift-orders">{s.orders.map((o) => <li key={o.id} className={o.status}>
          <span className="so-time">{time(o.created_at)}</span><span>#{receipt(o)}{o.table_name ? ` · ${o.table_name}` : ''}{o.staff_name ? ` · ${o.staff_name}` : ''}<small className="muted"> · {o.items.map((i) => `${i.qty} ${i.name}`).join(', ')}</small></span>
          <span className="so-pay">{o.status === 'voided' ? 'Voided' : o.status === 'open' ? 'Not paid yet' : `${paymentLabel(o.payment_method)}${o.paid_at && time(o.paid_at) !== time(o.created_at) ? ` · paid ${time(o.paid_at)}` : ''}`}</span><span className="num">{money(o.total_cents)}</span>
        </li>)}</ul> : <p className="hint">No orders in this shift.</p>}</td></tr>}
      </Fragment>)}
    </Table>}
  </Panel>;
}
