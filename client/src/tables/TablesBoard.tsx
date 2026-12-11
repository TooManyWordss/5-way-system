import { useEffect, useState } from 'react';
import { money, time } from '../shared/format';
import type { DiningTable, TableChoice } from '../shared/types';
import { FloorMap } from './FloorMap';
import { minutesSince, tagName } from './tables';
import { paymentLabel } from '../../../dining-domain.js';
import type { PayMethod } from '../shared/types';

// Choose a table for the next sale, see who's sitting where, and bill a table out.
// With `onRequestBill` (the waiter's panel) a seated table asks the cashier for its bill instead of billing out.
// With `onPrintBill`, the table's bill prints on the cashier printer before they pay, to take to the table.
// With `onMove`, a seated party can move to a free table (the cashier moves it; a waiter asks the cashier).
// With `onJoin`/`onUnjoin`, tables are joined for one bill (a family over several tables): Bill out on any of them
// bills them all, and paying frees them all.
export function TablesBoard({ tables: all, chosenId, onChoose, onBillOut, onRequestBill, onMove, onJoin, onUnjoin, onPrintBill, onTakeout, compact = false, quickSeat = false }: { tables: DiningTable[]; chosenId?: number | null; onChoose: (c: TableChoice) => void; onBillOut: (t: DiningTable) => void; onRequestBill?: (t: DiningTable, payBy: PayMethod) => void; onMove?: (from: DiningTable, to: DiningTable) => void; onJoin?: (t: DiningTable, ids: number[]) => void; onUnjoin?: (t: DiningTable) => void; onPrintBill?: (t: DiningTable) => void; onTakeout?: () => void; compact?: boolean; quickSeat?: boolean }) {
  // Takeout tabs (the till's and the waiters') are listed above the map; everything else here is about the floor's tables.
  const tables = all.filter(x => x.kind !== 'takeout'), takeouts = all.filter(x => x.kind === 'takeout' && x.party);
  const [selectedId, setSelectedId] = useState<number | null>(chosenId ?? null), [guests, setGuests] = useState(2), [tag, setTag] = useState<'vip' | 'repeat' | null>(null), [moveTo, setMoveTo] = useState('');
  const t = all.find(x => x.id === selectedId), takeout = t?.kind === 'takeout';
  // The tables billed with this one (itself included), what they owe together, and any bill request among them.
  const together = t?.group ? t.group.tables.map(g => tables.find(x => x.id === g.id)).filter((x): x is DiningTable => !!x) : t ? [t] : [];
  const groupUnpaid = together.reduce((n, x) => n + (x.party?.unpaid_cents ?? 0), 0), asked = together.find(x => x.party?.bill_requested_at)?.party;
  const groupName = together.map(x => x.name).join(' + ');
  const [joinOpen, setJoinOpen] = useState(false), [joinPicks, setJoinPicks] = useState<number[]>([]);
  useEffect(() => { setJoinOpen(false); setJoinPicks([]); }, [selectedId]);
  const joinBox = t && onJoin && !takeout ? <div className="join-tables">
    {t.group && <p className="status joined-note">🔗 Joined with {t.group.tables.filter(g => g.id !== t.id).map(g => g.name).join(', ')} · one bill{groupUnpaid ? <> · <strong>{money(groupUnpaid)}</strong> together</> : ''}</p>}
    {t.group && onUnjoin && <div className="join-picks">{together.map(x => <button type="button" key={x.id} className="chip" aria-label={`Take ${x.name} off the joined bill`} onClick={() => onUnjoin(x)}>{x.name} ✕</button>)}<span className="hint">Tap a table to take it off the joined bill</span></div>}
    {!joinOpen ? <button type="button" className="btn" onClick={() => setJoinOpen(true)}>{t.group ? 'Join more tables' : 'Join with other tables'}</button> : <>
      <p className="hint">Tap the tables to bill together with {groupName}:</p>
      <div className="join-picks">{tables.filter(x => !together.some(y => y.id === x.id)).map(x => <button type="button" key={x.id} className={`chip ${x.party ? 'busy' : ''} ${joinPicks.includes(x.id) ? 'active' : ''}`} aria-pressed={joinPicks.includes(x.id)} onClick={() => setJoinPicks(p => p.includes(x.id) ? p.filter(id => id !== x.id) : [...p, x.id])}>{x.name}{x.group ? ' 🔗' : ''}</button>)}</div>
      <div className="sheet-actions"><button type="button" className="btn" onClick={() => { setJoinOpen(false); setJoinPicks([]); }}>Cancel</button><button type="button" className="btn primary" disabled={!joinPicks.length} onClick={() => { onJoin(t, joinPicks); setJoinOpen(false); setJoinPicks([]); }}>Join {joinPicks.length ? `${joinPicks.length + together.length} tables` : ''}</button></div>
    </>}
  </div> : null;
  useEffect(() => { setSelectedId(chosenId ?? null); }, [chosenId]);
  useEffect(() => { if (t && !t.party) { setGuests(Math.min(2, t.seats)); setTag(null); } }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps
  const busy = tables.filter(x => x.party).length;
  // With quickSeat, one tap on a free table starts its order (2 guests by default, changed on the order screen);
  // an occupied table still opens its details: add an order or bill out.
  const pick = (x: DiningTable) => { if (quickSeat && !x.party) onChoose({ id: x.id, name: x.name, guests: Math.min(2, x.seats), tag: null, seatedAt: new Date().toISOString() }); else setSelectedId(x.id); };
  return <div className={`tables-board${compact ? ' compact' : ''}`}>{/* Always there, one line high, so a takeout opened on any tablet never moves the map on the others. */}<div className="takeout-tabs" aria-label="Takeout tabs"><strong>Takeout tabs</strong>{!takeouts.length && <span className="hint">None waiting</span>}{takeouts.map(x => <button key={x.id} className={`chip busy ${selectedId === x.id ? 'active' : ''}`} onClick={() => setSelectedId(x.id)}>{x.name.replace(/^Takeout · /, '')}{x.party ? ` · ${money(x.party.unpaid_cents)}` : ''}{x.party?.bill_requested_at ? ' 🔔' : ''}</button>)}</div><FloorMap tables={tables} selectedId={selectedId} onPick={pick} />
    <div className="table-detail">{!t ? (quickSeat ? null : <p className="hint">{busy} of {tables.length} tables occupied. Tap a table on the map.</p>) : t.party ? <>
      <h3>{t.name} <span className="pill void">{takeout ? 'Takeout · not paid yet' : 'Occupied'}</span>{t.party.customer_tag && <span className="pill">{tagName(t.party.customer_tag)}</span>}</h3>
      <p>{takeout ? 'Ordered' : 'Seated'} {time(t.party.seated_at)} · {minutesSince(t.party.seated_at)} min{t.party.guests && !takeout ? ` · ${t.party.guests} guests` : ''}</p>
      <p>{t.party.receipts.map(r => `#${r.label} ${money(r.total_cents)} (${time(r.created_at)})${r.paid ? ' paid' : ''}`).join(' · ')}</p>
      <p className="table-bill">{t.party.unpaid_cents ? <>Bill so far <strong>{money(t.party.unpaid_cents)}</strong> · not paid yet</> : 'Everything is paid.'}</p>
      {!!(t.party as any).awaiting && <p className="status warn">{(t.party as any).awaiting} waiter order{(t.party as any).awaiting === 1 ? '' : 's'} waiting for the cashier’s approval (already sent to the kitchen and bar)</p>}
      {onMove && !takeout && <div className="move-table"><label>Move this party to<select value={moveTo} onChange={(e) => setMoveTo(e.target.value)}><option value="">Choose a free table</option>{tables.filter((x) => !x.party && x.id !== t.id).map((x) => <option key={x.id} value={x.id}>{x.name} · {x.seats} seats</option>)}</select></label><button type="button" className="btn" disabled={!moveTo} onClick={() => { const to = tables.find((x) => x.id === Number(moveTo)); if (to) { onMove(t, to); setMoveTo(''); } }}>{onRequestBill ? 'Ask to move' : 'Move'}</button></div>}
      {joinBox}
      {asked?.bill_requested_at && <p className="status warn">Bill requested{asked.bill_requested_by ? ` by ${asked.bill_requested_by}` : ''} · paying by {paymentLabel(asked.bill_pay_by)} · {time(asked.bill_requested_at)}</p>}
      <div className="sheet-actions">{onRequestBill ? (asked?.bill_requested_at ? <button className="btn primary" disabled>Waiting for the cashier</button> : (['cash', 'card', 'qr'] as const).map(m => <button key={m} className="btn primary" disabled={!groupUnpaid} onClick={() => onRequestBill(t, m)}>Request bill · {paymentLabel(m)}</button>)) : <button className="btn primary" onClick={() => onBillOut(t)}>{t.group ? `Bill out ${groupName}` : 'Bill out'}</button>}{onPrintBill && groupUnpaid > 0 && <button className="btn" onClick={() => onPrintBill(t)}>🧾 Print bill{t.group ? ` · ${groupName}` : ''}</button>}<button className="btn" onClick={() => onChoose({ id: t.id, name: t.name, guests: t.party!.guests, tag: (t.party!.customer_tag as any) ?? null, seatedAt: t.party!.seated_at, takeout })}>Add to {t.name}</button></div>
    </> : <>
      <h3>{t.name} <span className="pill ready">Free</span> <span className="hint">{t.seats} seats</span></h3>
      <div className="table-form"><span>Guests</span><span className="qty"><button type="button" aria-label="One fewer guest" onClick={() => setGuests(g => Math.max(1, g - 1))}>−</button><span>{guests}</span><button type="button" aria-label="One more guest" onClick={() => setGuests(g => Math.min(50, g + 1))}>+</button></span>
        {(['vip', 'repeat'] as const).map(v => <button type="button" key={v} className={`chip ${tag === v ? 'active' : ''}`} aria-pressed={tag === v} onClick={() => setTag(tag === v ? null : v)}>{tagName(v)}</button>)}</div>
      {joinBox}
      {chosenId === t.id && <p className="hint">Ordering for {t.name}. Add items, then complete the sale.</p>}<div className="sheet-actions">{t.group && groupUnpaid > 0 && !onRequestBill && <button className="btn" onClick={() => onBillOut(t)}>Bill out {groupName}</button>}<button className="btn primary" onClick={() => onChoose({ id: t.id, name: t.name, guests, tag, seatedAt: new Date().toISOString() })}>{chosenId === t.id ? 'Update guests' : `Seat at ${t.name}`}</button></div>
    </>}{onTakeout && <button className="link" onClick={onTakeout}>No table · takeout</button>}</div>
    {!compact && <div className="table-chips" aria-label="All tables">{tables.map(x => <button key={x.id} className={`chip ${x.party ? 'busy' : ''} ${selectedId === x.id ? 'active' : ''}`} onClick={() => pick(x)}>{x.name}{x.group ? ' 🔗' : ''}{x.party ? ` · ${minutesSince(x.party.seated_at)}m` : ''}</button>)}</div>}
  </div>;
}
