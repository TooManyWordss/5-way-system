import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import { time } from '../shared/format';
import { HOUSE_STATUS, houseItems, type HouseOrder } from '../shared/house';

// ----- On the house, at the till: what was asked for today and where each one stands -----
export function useHouseOrders(enabled: boolean) {
  const [data, setData] = useState<{ approvers: string[]; orders: HouseOrder[] }>({ approvers: [], orders: [] });
  const load = useCallback(async () => { if (enabled) try { setData(await api('/api/house-orders')); } catch { /* offline: keep the last list */ } }, [enabled]);
  useEffect(() => { void load(); window.addEventListener('house.live', load); window.addEventListener('online', load); return () => { window.removeEventListener('house.live', load); window.removeEventListener('online', load); }; }, [load]);
  return { ...data, load, attention: data.orders.filter((o) => o.status === 'pending' || (o.status === 'approved' && !o.printed)).length };
}

export function HouseRequests({ house, onPrint, notify }: { house: ReturnType<typeof useHouseOrders>; onPrint: (o: HouseOrder) => void; notify: (t: string) => void }) {
  if (!house.orders.length) return null;
  const cancel = async (o: HouseOrder) => { try { await api(`/api/house-orders/${o.id}/cancel`, { method: 'POST', body: {} }); notify(`${o.label} cancelled`); } catch (e) { notify((e as Error).message); } void house.load(); };
  return <div className="requests-view"><h2>On the house · today</h2>{house.orders.map((o) => <article className="receipt-card request-card" key={o.id}>
    <div className="rc-head"><strong>{o.table_name}</strong><span className="rc-time">{o.label} · {time(o.requested_at)}</span><span className={`pill ${o.status === 'approved' ? 'ready' : o.status === 'pending' ? 'wait' : 'void'}`}>{HOUSE_STATUS[o.status]}</span>{o.status === 'approved' && !o.printed && <span className="pill void">Not printed yet</span>}</div>
    <div>{houseItems(o)}</div>
    <div className="rc-foot"><span className="rc-meta">{o.status === 'pending' && o.approvers.length > 1 && 'Any one can approve: '}{o.approvers.map((a) => `${a.decision === 'approve' ? '✓' : a.decision === 'decline' ? '✕' : '…'} ${a.name}`).join(' · ')}</span>
      {o.status === 'pending' && <button className="btn small danger-outline" onClick={() => void cancel(o)}>Cancel request</button>}
      {o.status === 'approved' && <button className={`btn small ${o.printed ? '' : 'primary'}`} onClick={() => onPrint(o)}>{o.printed ? 'Print again' : 'Print'}</button>}
    </div>
  </article>)}</div>;
}

// The print screen's version (the other printer types use encodeHouseOrder).
export function HouseSlip({ o, storeName }: { o: any; storeName: string }) {
  return <div className="r-slip"><div className="r-center r-name">{storeName}</div><div className="r-center r-banner">ON THE HOUSE ORDER</div>{o.reprint && <div className="r-center">*** REPRINT ***</div>}<div className="r-center r-slip-table">{o.table_name}{o.guests ? ` · ${o.guests} guest${o.guests === 1 ? '' : 's'}` : ''}</div><div className="r-center">{o.receipt_label} · {time(o.created_at)}</div>{o.staff_name && <div className="r-center">Cashier: {o.staff_name}</div>}<hr />
    {o.items.map((i: any, n: number) => <div className="r-slip-line" key={n}>{i.qty} × {i.name}{i.note && <div className="r-slip-note">{i.note}</div>}</div>)}<hr /><div className="r-row r-total"><strong>TO PAY</strong><strong>₱0.00</strong></div>{o.approved_by?.length > 0 && <div className="r-center">Approved by {o.approved_by.join(' & ')}</div>}<div className="r-center r-notice">NOT A SALE · THIS DOCUMENT IS NOT VALID FOR CLAIM OF INPUT TAX</div></div>;
}
