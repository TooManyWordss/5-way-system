import React, { useState } from 'react';
import { money, time } from '../shared/format';
import { Panel, Table } from '../shared/ui';
import { tagName } from '../tables/tables';
import type { Order, TableVisit } from '../shared/types';

// Sales & orders → Orders. One row per customer: a table's additional orders stay with their first order (C-1 ordering
// again is still one row), takeout tabs likewise, and a counter sale is a row of its own. Rows are split into the
// Morning shift (10 AM – 3 PM) and the Afternoon shift (3 PM – 12 AM) by when the customer arrived, and arranged by
// table, then customer number (the 1st, 2nd… party at that table that day), with takeouts and counter sales after.

// An order's state. A paid or billed-out order is done in the kitchen too: the customer has it.
export const orderStatus = (o: Order) => o.status === 'voided' ? 'voided' : o.status === 'open' ? 'at the table' : o.status === 'held' ? 'waiting for the cashier' : o.edit_count ? 'edited' : 'paid';
export const kitchenLabel = (o: Order) => o.status === 'voided' ? 'cancelled' : o.status === 'paid' ? 'done' : o.kitchen_status === 'none' ? '—' : o.kitchen_status === 'new' ? 'waiting' : o.kitchen_status;

const SHIFTS = [
  { id: 'morning', label: 'Morning shift', hours: '10 AM – 3 PM' },
  { id: 'afternoon', label: 'Afternoon shift', hours: '3 PM – 12 AM' },
] as const;
// The hour in Manila (0–23); anything before 3 PM, including before opening at 10 AM, belongs to the morning shift.
const manilaHour = (iso: string) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Manila', hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso)));
const shiftOf = (iso: string) => (manilaHour(iso) < 15 ? 'morning' : 'afternoon');
const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

type Customer = { key: string; kind: 'table' | 'takeout' | 'counter'; place: string; number: number | null; arrived: string; orders: Order[]; guests: number | null; tag: string | null };

function customers(orders: Order[], visits: TableVisit[]): Customer[] {
  const tabs = new Map(visits.filter(v => v.key.startsWith('visit|')).map(v => [v.key.slice(6), v]));
  const takeouts = new Set(visits.filter(v => v.takeout).map(v => v.table_id));
  const groups = new Map<string, Customer>();
  for (const o of [...orders].sort((a, b) => (a.created_at < b.created_at ? -1 : 1))) {
    const tab = o.table_id == null && o.visit_id ? tabs.get(o.visit_id) : undefined;
    const key = o.table_id != null ? `t|${o.table_id}|${o.seated_at ?? o.created_at}` : tab ? `v|${o.visit_id}` : `o|${o.id}`;
    let c = groups.get(key);
    if (!c) {
      const takeout = o.table_id != null && (takeouts.has(o.table_id) || /^Takeout\b/.test(o.table_name ?? ''));
      c = { key, kind: o.table_id != null ? (takeout ? 'takeout' : 'table') : tab ? 'table' : 'counter', place: o.table_name ?? tab?.table_name ?? 'Counter',
        number: null, arrived: o.seated_at ?? tab?.time_in ?? o.created_at, orders: [], guests: o.guests ?? tab?.guests ?? null, tag: o.customer_tag ?? null };
      groups.set(key, c);
    }
    c.orders.push(o);
    if (o.guests != null) c.guests = Math.max(c.guests ?? 0, o.guests);
  }
  // Customer numbers: the order people sat at each table during the day.
  const byPlace = new Map<string, Customer[]>();
  for (const c of groups.values()) if (c.kind === 'table') byPlace.set(c.place, [...(byPlace.get(c.place) ?? []), c]);
  for (const list of byPlace.values()) list.sort((a, b) => (a.arrived < b.arrived ? -1 : 1)).forEach((c, i) => { c.number = i + 1; });
  const rank = { table: 0, takeout: 1, counter: 2 } as const;
  return [...groups.values()].sort((a, b) => rank[a.kind] - rank[b.kind]
    || (a.kind === 'table' ? natural(a.place, b.place) || (a.number ?? 0) - (b.number ?? 0) : a.arrived < b.arrived ? -1 : 1));
}

export function OrdersList({ orders, visits, onEdit, onVoid }: { orders: Order[]; visits: TableVisit[]; onEdit: (o: Order) => void; onVoid: (o: Order) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const all = customers(orders, visits);
  return <Panel className="orders-list" title={<>Orders <span className="pill">Tap a row for details</span></>}>
    {!all.length && <p className="empty">No orders on this day.</p>}
    {SHIFTS.map(shift => {
      const list = all.filter(c => shiftOf(c.arrived) === shift.id), live = list.flatMap(c => c.orders).filter(o => o.status !== 'voided');
      return <section key={shift.id} className={`ol-shift ol-${shift.id}`}>
        <h3>{shift.label} <span className="ol-hours">{shift.hours}</span><span className="pill">{list.length} customer{list.length === 1 ? '' : 's'} · {money(live.reduce((n, o) => n + o.total_cents, 0))}</span></h3>
        {!list.length ? <p className="empty">No orders in the {shift.label.toLowerCase()}.</p> :
          <Table headers={['Table / customer', 'Order', 'Time', 'Items', 'Status', 'Kitchen', 'Total']}>{list.map(c => {
            const kept = c.orders.filter(o => o.status !== 'voided'), status = c.orders.some(o => o.status === 'open' || o.status === 'held') ? (c.kind === 'takeout' ? 'not picked up' : 'at the table') : !kept.length ? 'voided' : kept.some(o => o.edit_count) ? 'edited' : 'paid';
            // One kitchen state for the customer: still being made if any order is, otherwise ready or done.
            const labels = kept.map(kitchenLabel);
            const kitchen = !kept.length ? 'cancelled' : labels.includes('preparing') ? 'preparing' : labels.includes('waiting') ? 'waiting' : labels.every(k => k === '—') ? '—' : labels.includes('ready') ? 'ready' : 'done';
            return <React.Fragment key={c.key}>
              <tr className={`receipt ${!kept.length ? 'voided' : ''}`} onClick={() => setOpen(open === c.key ? null : c.key)} aria-expanded={open === c.key}>
                <td><strong>{c.place}</strong>{c.number != null && <span className="ol-cust"> · Customer {c.number}</span>}{c.tag && <span className="pill">{tagName(c.tag)}</span>}</td>
                <td>{c.orders.map(o => `#${o.receipt_label ?? o.receipt_no}`).join(' + ')}{c.orders.length > 1 && <span className="pill">{c.orders.length} orders</span>}</td>
                <td>{time(c.arrived)}</td>
                <td className="num">{kept.reduce((n, o) => n + o.items.reduce((m, i) => m + i.qty, 0), 0)}</td>
                <td><span className={`pill ${status === 'voided' ? 'void' : status === 'paid' ? 'ready' : ''}`}>{status}</span></td>
                <td><span className={`pill ${kitchen === 'done' || kitchen === 'ready' ? 'ready' : kitchen === 'cancelled' ? 'void' : ''}`}>{kitchen}</span></td>
                <td className="num">{money(kept.reduce((n, o) => n + o.total_cents, 0))}</td>
              </tr>
              {open === c.key && <tr className="detail"><td colSpan={7}>
                {c.kind !== 'counter' && <p className="ol-visit">{c.place}{c.number != null ? ` · Customer ${c.number}` : ''}{c.guests && c.kind === 'table' ? ` · ${c.guests} guests` : ''} · arrived {time(c.arrived)} · {(() => { const out = c.orders.map(o => o.billed_out_at).filter(Boolean).sort().pop(); return out && !c.orders.some(o => o.status === 'open' || o.status === 'held') ? `left ${time(out)} (${Math.round((new Date(out).getTime() - new Date(c.arrived).getTime()) / 60000)} min)` : c.kind === 'takeout' ? 'not picked up yet' : 'still at the table'; })()}</p>}
                {c.orders.map((o, n) => <div key={o.id} className={`ol-order ${o.status === 'voided' ? 'voided' : ''}`}>
                  <div className="ol-order-head"><strong>#{o.receipt_label ?? o.receipt_no}</strong> · {time(o.created_at)} · {n === 0 ? (c.orders.length > 1 ? 'first order' : 'order') : 'added order'}{o.station === 'barista' && <span className="pill">barista</span>} · <span className={`pill ${o.status === 'voided' ? 'void' : ''}`}>{orderStatus(o)}</span>{o.staff_name && <span className="muted"> · by {o.staff_name}</span>}</div>
                  <ul className="detail-items">{o.items.map((i, k) => <li key={k}><span>{i.qty} × {i.name} @ {money(i.unit_price_cents ?? 0)}{i.kitchen_ready_at && <span className="ready-mark"> · ✓ ready {time(i.kitchen_ready_at)}</span>}</span><span>{money(i.qty * (i.unit_price_cents ?? 0))}</span></li>)}
                    <li><strong>Order total</strong><strong>{money(o.total_cents)}</strong></li>{o.void_reason && <li>Void reason: {o.void_reason}</li>}</ul>
                  {o.status !== 'voided' && <div className="detail-actions"><button className="btn small" onClick={() => onEdit(o)}>Edit order</button><button className="btn small danger-outline" onClick={() => onVoid(o)}>Void</button></div>}
                </div>)}
                {c.orders.length > 1 && <p className="ol-total"><strong>{c.place}{c.number != null ? ` · Customer ${c.number}` : ''} total</strong><strong>{money(kept.reduce((n, o) => n + o.total_cents, 0))}</strong></p>}
              </td></tr>}
            </React.Fragment>;
          })}</Table>}
      </section>;
    })}
  </Panel>;
}
