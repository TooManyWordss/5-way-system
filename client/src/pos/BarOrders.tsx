import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { money, time } from '../shared/format';

// ----- Bar orders: the barista sends, the cashier takes the money -----
// The barista's "Send to cashier" (with their PIN) puts an order here. The cashier taps Take payment, which
// loads it into the cart, and confirms the sale with their PIN. Either side can cancel a waiting order.

export type BarOrder = {
  id: number; created_at: string; staff_name: string | null; customer: string | null; status: 'waiting' | 'confirmed' | 'cancelled';
  total_cents: number; closed_at: string | null; closed_by: string | null; cancel_reason: string | null; receipt_label: string | null;
  items: { menuItemId: number; qty: number }[]; discount: any; lines: { name: string; qty: number }[];
};

export function useBarOrders(onNew?: (order: BarOrder) => void) {
  const [orders, setOrders] = useState<BarOrder[]>([]);
  const [seen, setSeen] = useState<Set<number> | null>(null);
  const load = useCallback(async () => {
    try { setOrders(await api<BarOrder[]>('/api/bar-orders')); } catch { /* offline: keep the last list */ }
  }, []);
  useEffect(() => {
    void load();
    window.addEventListener('pos.bar', load);
    return () => window.removeEventListener('pos.bar', load);
  }, [load]);
  // Tell the cashier when a new one arrives (not the ones already there when the till opened).
  useEffect(() => {
    if (seen) for (const o of orders) if (o.status === 'waiting' && !seen.has(o.id)) onNew?.(o);
    setSeen(new Set(orders.map((o) => o.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders]);
  return { orders, load, waiting: orders.filter((o) => o.status === 'waiting') };
}

export function BarOrderList({ orders, atBar, onTake, onCancel }: { orders: BarOrder[]; atBar: boolean; onTake?: (o: BarOrder) => void; onCancel: (o: BarOrder) => void }) {
  const waiting = orders.filter((o) => o.status === 'waiting'), done = orders.filter((o) => o.status !== 'waiting');
  const card = (o: BarOrder) => <article className={`receipt-card bar-card${o.status === 'waiting' ? '' : ' closed'}`} key={o.id}>
    <div className="rc-head">
      <strong>{o.customer ?? 'Bar order'}</strong>
      <span className="rc-time">{time(o.created_at)}</span>
      {o.status === 'waiting' ? <span className="pill wait">Waiting for payment</span>
        : o.status === 'confirmed' ? <span className="pill done">Paid{o.receipt_label ? ` · #${o.receipt_label}` : ''}</span>
        : <span className="pill void">Cancelled</span>}
      <span className="rc-total">{money(o.total_cents)}</span>
    </div>
    <div>{o.lines.map((l) => `${l.qty}× ${l.name}`).join(' · ')}</div>
    <div className="rc-foot">
      <span className="rc-meta">Sent by {o.staff_name ?? 'the bar'}{o.closed_at ? ` · ${o.status === 'confirmed' ? 'Paid' : 'Cancelled'} by ${o.closed_by ?? '—'} at ${time(o.closed_at)}${o.cancel_reason ? ` · ${o.cancel_reason}` : ''}` : ''}</span>
      {o.status === 'waiting' && <>
        <button className="btn small danger-outline" onClick={() => onCancel(o)}>{atBar ? 'Cancel' : 'Reject'}</button>
        {!atBar && onTake && <button className="btn small primary" onClick={() => onTake(o)}>Take payment</button>}
      </>}
    </div>
  </article>;
  if (!orders.length) return <p className="empty">{atBar ? 'Nothing sent to the cashier yet today.' : 'No bar orders yet today.'}</p>;
  return <div className="bar-list">
    {waiting.length > 0 && <><h3>{atBar ? 'Waiting for the cashier' : 'Waiting for payment'}</h3>{waiting.map(card)}</>}
    {done.length > 0 && <><h3>{atBar ? 'Sent earlier today' : 'Done today'}</h3>{done.map(card)}</>}
  </div>;
}
