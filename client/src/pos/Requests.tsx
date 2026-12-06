import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { money, time } from '../shared/format';
import type { Order } from '../shared/types';

// ----- Waiter requests (the cashier's till) -----
// A waiter's order goes to the kitchen and barista (and the cashier's copy prints) as soon as it's sent; it waits
// here, off the table's bill, until the cashier approves it or rejects it (its stock goes back, the stations get
// an ORDER CANCELLED slip). A waiter asking to move
// a party to another table waits here too. Each answer is signed with the cashier's code.

type Move = { id: number; from_name: string; to_name: string; requested_by: string | null; requested_at: string };
export type Requests = { orders: Order[]; moves: Move[] };

export function useRequests(enabled: boolean) {
  const [data, setData] = useState<Requests>({ orders: [], moves: [] });
  const load = useCallback(async () => { if (enabled) try { setData(await api<Requests>('/api/requests')); } catch { /* offline: keep the last list */ } }, [enabled]);
  useEffect(() => {
    void load();
    window.addEventListener('pos.requests', load); window.addEventListener('online', load);
    return () => { window.removeEventListener('pos.requests', load); window.removeEventListener('online', load); };
  }, [load]);
  return { ...data, count: data.orders.length + data.moves.length, load };
}

// `signed(title, label, run)` asks for the cashier's code when one is needed, then runs the answer with it.
export function RequestsView({ requests, signed, notify, onChanged }: {
  requests: ReturnType<typeof useRequests>; notify: (m: string) => void; onChanged: () => void;
  signed: (title: string, label: string, run: (code: string) => void) => void;
}) {
  const answer = (url: string, body: object, done: string) => async (code: string) => {
    try { await api(url, { method: 'POST', body: { ...body, ...(code ? { staffCode: code } : {}) } }); notify(done); void requests.load(); onChanged(); }
    catch (e) { notify((e as Error).message); }
  };
  const { orders, moves } = requests;
  if (!orders.length && !moves.length) return <div className="requests-view"><p className="empty">No waiter requests right now. Waiters’ orders and table moves wait here for your approval.</p></div>;
  return <div className="requests-view">
    {orders.length > 0 && <h2>Orders from waiters</h2>}
    {orders.map((o) => <article className="receipt-card request-card" key={o.id}>
      <div className="rc-head"><strong>{o.table_name ?? 'Takeout'}</strong><span className="rc-time">{time(o.created_at)}</span><span className="pill wait">Waiting for approval</span><span className="rc-total">{money(o.total_cents)}</span></div>
      <div>{o.items.map((i) => `${i.qty}× ${i.name}${i.note ? ` (${i.note})` : ''}`).join(' · ')}</div>
      <div className="rc-foot"><span className="rc-meta">Sent by {o.staff_name ?? 'a waiter'}</span>
        <button className="btn small danger-outline" onClick={() => signed(`Reject the order for ${o.table_name ?? 'takeout'}`, 'Reject', answer(`/api/requests/order/${o.id}/reject`, {}, `Rejected · the kitchen and bar get an ORDER CANCELLED slip`))}>Reject</button>
        <button className="btn small primary" onClick={() => signed(`Approve the order for ${o.table_name ?? 'takeout'} · ${money(o.total_cents)}`, 'Approve', answer(`/api/requests/order/${o.id}/approve`, {}, `Approved · added to ${o.table_name ?? 'the table'}’s bill`))}>Approve</button>
      </div>
    </article>)}
    {moves.length > 0 && <h2>Table moves</h2>}
    {moves.map((m) => <article className="receipt-card request-card" key={`move-${m.id}`}>
      <div className="rc-head"><strong>{m.from_name} → {m.to_name}</strong><span className="rc-time">{time(m.requested_at)}</span><span className="pill wait">Waiting for approval</span></div>
      <div className="rc-foot"><span className="rc-meta">Asked by {m.requested_by ?? 'a waiter'}</span>
        <button className="btn small danger-outline" onClick={() => signed(`Reject moving ${m.from_name} to ${m.to_name}`, 'Reject', answer(`/api/requests/move/${m.id}/reject`, {}, 'Move rejected'))}>Reject</button>
        <button className="btn small primary" onClick={() => signed(`Move ${m.from_name} to ${m.to_name}`, 'Approve', answer(`/api/requests/move/${m.id}/approve`, {}, `${m.from_name} moved to ${m.to_name}`))}>Approve</button>
      </div>
    </article>)}
  </div>;
}
