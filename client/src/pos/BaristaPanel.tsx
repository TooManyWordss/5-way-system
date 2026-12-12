import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { DiningKitchen } from '../dining';
import { api } from '../shared/api';
import { ticketOrder, time } from '../shared/format';
import { chime } from '../shared/sound';
import { storageKey, STORE } from '../shared/store';
import type { Line, Order } from '../shared/types';

// The barista's queue, inside the cashier's screen: every drink and dessert still to make, next to whatever the
// cashier is doing. Each item goes Waiting → Preparing → Done with a tap, as on the kitchen's screen. The kitchen's
// food isn't here, and finishing a drink leaves the rest of the order with the kitchen.
const itemState = (i: Line) => i.kitchen_ready_at ? 'ready' : i.kitchen_started_at ? 'cooking' : 'waiting';
const LABEL = { waiting: 'Waiting · tap to start', cooking: 'Preparing · tap when done', ready: 'Done' } as const;
const mine = (i: Line) => i.sends_to_kitchen !== 0 && i.station === 'barista' && i.qty > 0;
const waited = (m: number) => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
const openKey = () => storageKey('baristaPanel'), widthKey = () => storageKey('baristaWidth');
// Beside the till where there's room for both; on a smaller screen it starts put away and opens over the till.
const roomy = () => matchMedia('(min-width: 1000px)').matches;
const MIN = 230, PUT_AWAY = 160;
const widest = () => Math.max(MIN, roomy() ? Math.min(420, innerWidth - 780) : Math.min(420, innerWidth));
const savedWidth = () => { const n = Number(localStorage.getItem(widthKey())); return n >= MIN ? n : null; };

// The cashier drags the column's edge (or its heading) to make it wider or narrower, and off to the side to put it
// away. Put away, it's a tab on the edge of the screen: drag that back in, or tap it.
export function useBaristaPanel(active: boolean, ready: boolean) {
  const shell = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(() => roomy() && localStorage.getItem(openKey()) !== 'closed');
  const [width, setWidth] = useState<number | null>(savedWidth), [dragging, setDragging] = useState(false), [count, setCount] = useState(0);
  const toggle = (next: boolean) => { setOpen(next); if (roomy()) localStorage.setItem(openKey(), next ? 'open' : 'closed'); };
  const show = (w: number | null) => { if (w == null) shell.current?.style.removeProperty('--barista-w'); else shell.current?.style.setProperty('--barista-w', `${w}px`); };
  useEffect(() => {
    // The tablet turned, or the window resized: never wider than there's room for.
    const fit = () => show(width == null ? null : Math.min(width, widest()));
    fit(); window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [width, ready]); // `ready`: the till's page is there to set it on
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);
  const drag = (e: ReactPointerEvent) => {
    if (e.button !== 0 || stopDrag.current || (e.currentTarget.tagName !== 'BUTTON' && (e.target as Element).closest('button'))) return;
    const id = e.pointerId, from = e.clientX, start = open ? shell.current?.querySelector<HTMLElement>('.barista-dock')?.offsetWidth ?? MIN : 0;
    let now = start, moved = false;
    const move = (m: PointerEvent) => {
      if (m.pointerId !== id) return;
      if (!moved) { if (Math.abs(m.clientX - from) < 6) return; moved = true; setDragging(true); setOpen(true); }
      now = Math.max(0, Math.min(widest(), start + from - m.clientX)); show(now);
    };
    const end = (m: PointerEvent) => {
      if (m.pointerId !== id) return;
      stopDrag.current?.();
      if (!moved) { if (!start && m.type === 'pointerup') toggle(true); return; }
      setDragging(false);
      // Let go near the side: put away, and it comes back as wide as it was.
      if (m.type === 'pointercancel' ? !start : now < PUT_AWAY) { toggle(false); show(width); return; }
      const next = Math.round(Math.max(MIN, m.type === 'pointercancel' ? start : now));
      show(next); setWidth(next); localStorage.setItem(widthKey(), String(next)); toggle(true);
    };
    stopDrag.current = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end); stopDrag.current = null; };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
  };
  return { shell, open: active && open, away: active && !open, dragging, toggle, drag, count, setCount };
}

export function BaristaPanel({ panel, state, notify }: { panel: ReturnType<typeof useBaristaPanel>; state: string; notify: (message: string) => void }) {
  const [tickets, setTickets] = useState<Order[]>([]), [tabs, setTabs] = useState(0), [now, setNow] = useState(Date.now()), [busy, setBusy] = useState(false);
  const seen = useRef<Set<number> | null>(null);
  const load = useCallback(() => api<Order[]>('/api/pos/barista-tickets', { redirectOnUnauthorized: false }).then((list) => {
    // Chimes for orders that come in while the till is open, not for those already waiting.
    if (seen.current && list.some((o) => !seen.current!.has(o.id))) chime();
    seen.current = new Set(list.map((o) => o.id));
    setTickets(list); setNow(Date.now());
  }).catch(() => {}), []);
  useEffect(() => {
    const refresh = () => void load(), tick = window.setInterval(refresh, 30000);
    refresh(); window.addEventListener('dining.live', refresh);
    return () => { clearInterval(tick); window.removeEventListener('dining.live', refresh); };
  }, [load]);
  useEffect(() => { if (state === 'Live') void load(); }, [state, load]); // and catch up after a dropped connection
  const total = tickets.length + tabs;
  useEffect(() => { panel.setCount(total); }, [total]);
  const send = async (url: string, body: object) => {
    setBusy(true);
    try { await api(url, { method: 'PATCH', body }); await load(); } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  };
  const step = (o: Order, i: Line) => { const at = itemState(i); return send(`/api/orders/${o.id}/items/${i.id}/kitchen`, { state: at === 'waiting' ? 'cooking' : at === 'cooking' ? 'ready' : 'waiting' }); };

  // Closed, it stays loaded: the count on its button and the chime keep going.
  return <>
  {panel.away && <button className="barista-tab" aria-label={`Show the barista’s orders, ${total} to make`} onPointerDown={panel.drag} onClick={(e) => { if (e.detail === 0) panel.toggle(true); }}><span>‹ Barista</span>{total > 0 && <b className="tab-count">{total}</b>}</button>}
  <aside className={`barista-dock ${panel.dragging ? 'dragging' : ''}`} aria-label="Barista" hidden={!panel.open}>
    <div className="barista-grip" onPointerDown={panel.drag} title="Drag to resize, or to the side to put away" aria-hidden="true" />
    <div className="barista-inner">
    <header onPointerDown={panel.drag}><h2>Barista {total > 0 && <span className="tab-count">{total}</span>}</h2><button className="btn small" onClick={() => panel.toggle(false)}>Hide ›</button></header>
    <div className="barista-list">
      {tickets.map((o) => {
        const items = o.items.filter(mine), begun = items.some((i) => itemState(i) !== 'waiting'), done = items.filter((i) => i.kitchen_ready_at).length;
        const age = Math.max(0, Math.floor((now - Date.parse(o.created_at)) / 60000));
        return <article key={o.id} className={`ticket ${begun ? 'preparing' : 'new'} ${age >= 10 ? 'late' : ''}`} style={{ order: ticketOrder(o.created_at) }}>
          <div className="ticket-head"><h3>{o.table_name ?? 'Takeout'} <span>#{o.receipt_label ?? o.receipt_no}</span></h3><span className="ticket-age">{waited(age)} · {time(o.created_at)}</span></div>
          <div className="ticket-state">{begun ? 'Preparing' : 'New'}{done > 0 && ` · ${done} of ${items.length} done`}</div>
          <ul>{items.map((i) => { const at = itemState(i); return <li key={i.id}><button type="button" className={`ticket-item ${at}`} disabled={busy} aria-label={`${i.qty} ${i.name}: ${LABEL[at]}`} onClick={() => void step(o, i)}>
            <span className="tick" aria-hidden="true">{at === 'ready' ? '✓' : at === 'cooking' ? '☕' : ''}</span>
            <span className="ti-body"><span><b className="q">{i.qty}×</b> <span className="ti-name">{i.name}</span></span>{i.note && <span className="ti-note">{i.note}</span>}<small className="ti-state">{LABEL[at]}</small></span>
          </button></li>; })}</ul>
          <button className={`btn ${begun ? 'primary' : ''}`} disabled={busy} onClick={() => void send(`/api/orders/${o.id}/kitchen`, { status: begun ? 'ready' : 'preparing', station: 'barista' })}>{begun ? 'All done' : 'Start all'}</button>
        </article>;
      })}
      {STORE === 'ambiente' && <DiningKitchen role="pos" station="barista" started chime={() => chime()} includeCounter={false} onCount={setTabs} />}
      {!total && <p className="barista-empty">No drinks or desserts to make</p>}
    </div>
    </div>
  </aside>
  </>;
}
