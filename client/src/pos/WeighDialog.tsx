import { useEffect, useState, type FormEvent } from 'react';
import { MAX_GRAMS, perLabel, sizeBands, sizeOf, weighedLine } from '../../../weighed.js';
import { api } from '../shared/api';
import { money } from '../shared/format';
import type { MenuItem } from '../shared/types';
import { Dialog } from '../shared/ui';

const bandText = (b: { from: number; below: number | null }) => b.below == null ? `${b.from} g and over` : b.from ? `${b.from}–${b.below - 1} g` : `under ${b.below} g`;
type Piece = { id: number; grams: number };

// A steak sold by weight. When the steaks are stocked piece by piece (USDA Prime, A5 Wagyu), the cashier taps
// the piece from stock: its weight names the size and sets the price, and that piece leaves the stock when the
// order is sent. With no pieces recorded, the cashier types what the scale shows.
export function WeighDialog({ item, taken = [], onAdd, onClose }: { item: MenuItem; taken?: number[]; onAdd: (grams: number, pieceId?: number) => void; onClose: () => void }) {
  const [grams, setGrams] = useState(''), [pieces, setPieces] = useState<Piece[] | null>(null);
  useEffect(() => { api<{ pieces: Piece[] }>(`/api/menu-pieces/${item.id}`, { redirectOnUnauthorized: false }).then((r) => setPieces(r.pieces), () => setPieces([])); }, [item.id]);
  const g = Number(grams), line = grams ? weighedLine(item, g) : null;
  const bands = sizeBands(item), size = line && !line.error ? sizeOf(item, g) : '';
  const submit = (e: FormEvent) => { e.preventDefault(); if (line && !line.error) { onAdd(g); onClose(); } };
  const free = (pieces ?? []).filter((p) => !taken.includes(p.id));
  if (pieces === null) return <Dialog title={`${item.name}`} onClose={onClose}><p className="hint">Looking up the pieces in stock…</p></Dialog>;
  if (pieces.length) return <Dialog title={`Pick the ${item.name}`} onClose={onClose}>
    <p className="hint">{money(item.price_cents)} per {perLabel(item)}. Each piece in stock was weighed when it came in; tap the one going on this order.</p>
    {free.length ? <div className="piece-grid" role="group" aria-label="Pieces in stock">{free.map((p) => { const w = weighedLine(item, p.grams), s = sizeOf(item, p.grams); return (
      <button type="button" key={p.id} className="piece-btn" onClick={() => { onAdd(p.grams, p.id); onClose(); }}>
        <strong>{p.grams} g</strong>{s && <span className="pill">{s}</span>}<span>{'error' in w ? '' : money(w.unit_price_cents)}</span><small>Piece #{p.id}</small>
      </button>); })}</div>
      : <p className="status warn">Every piece in stock is already on this order.</p>}
    <div className="sheet-actions"><button type="button" className="btn" onClick={onClose}>Cancel</button></div>
  </Dialog>;
  return <Dialog title={`Weigh the ${item.name}`} onClose={onClose}>
    <form className="weigh" onSubmit={submit}>
      <p className="hint">{money(item.price_cents)} per {perLabel(item)}. No pieces are recorded in stock, so weigh the steak and type its weight.</p>
      {bands.length > 0 && <div className="weigh-sizes" role="group" aria-label="Sizes">{bands.map(b => <div key={b.name} className={`weigh-size ${size === b.name ? 'active' : ''}`} aria-current={size === b.name || undefined}><strong>{b.name}</strong><span>{bandText(b)}</span></div>)}</div>}
      <label>Weight in grams<input autoFocus inputMode="numeric" pattern="[0-9]*" maxLength={4} placeholder="e.g. 85" value={grams} onChange={e => setGrams(e.target.value.replace(/\D/g, ''))}/></label>
      <p className={`weigh-result ${line?.error ? 'status error' : ''}`} role="status">{!line ? `Up to ${MAX_GRAMS.toLocaleString('en-PH')} g` : line.error ?? <>{line.name} · <strong>{money(line.unit_price_cents)}</strong></>}</p>
      <div className="sheet-actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!line || !!line.error}>Add to order</button>
      </div>
    </form>
  </Dialog>;
}
