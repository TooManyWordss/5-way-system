import { useCallback, useEffect, useState } from 'react';
import { api } from '../shared/api';
import type { InventoryItem } from '../shared/types';
import { StaffCode } from '../shared/ui';

type Piece = { id: number; grams: number; added_at: string; added_by?: string | null };
const REASONS = ['Spoiled', 'Staff meal', 'Counted wrong'];

// USDA Prime and A5 Wagyu are stocked piece by piece. Staff say how many pieces came in and type each one's
// weight; every piece is kept on its own, and the till sells a steak by picking one. A piece that won't be sold
// (spoiled, a staff meal, counted wrong) is taken out with a reason. Every change is signed with the staff code.
export function PiecesPanel({ item, signed, needCode, code, setCode, notify, onChanged, onClose }: {
  item: InventoryItem; signed: object; needCode: boolean; code: string; setCode: (c: string) => void;
  notify: (m: string) => void; onChanged: () => void; onClose: () => void;
}) {
  const [pieces, setPieces] = useState<Piece[]>([]), [count, setCount] = useState(''), [weights, setWeights] = useState<string[]>([]);
  const [picked, setPicked] = useState<Piece | null>(null), [reason, setReason] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ pieces: Piece[] }>(`/api/inventory/${item.id}/pieces`).then((r) => setPieces(r.pieces)).catch(() => {}), [item.id]);
  useEffect(() => { void load(); }, [load]);
  // "How many pieces?" makes one weight box per piece.
  const n = Math.min(100, Math.max(0, Number(count) || 0));
  useEffect(() => { setWeights((w) => Array.from({ length: n }, (_, i) => w[i] ?? '')); }, [n]);
  const ready = n > 0 && weights.every((w) => Number(w) >= 1);
  const total = pieces.reduce((g, p) => g + p.grams, 0);
  const codeOk = () => { if (needCode && code.length < 4) { notify('Enter your staff code'); return false; } return true; };

  async function addPieces() {
    if (!ready || !codeOk()) return;
    setBusy(true);
    try {
      await api(`/api/inventory/${item.id}/pieces`, { method: 'POST', body: { weights: weights.map(Number), ...signed } });
      notify(`${n} ${item.name} piece${n === 1 ? '' : 's'} added`); setCount(''); setWeights([]); void load(); onChanged();
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }
  async function takeOut() {
    if (!picked || !reason.trim() || !codeOk()) return;
    setBusy(true);
    try {
      await api(`/api/inventory/pieces/${picked.id}/remove`, { method: 'POST', body: { reason: reason.trim(), ...signed } });
      notify(`The ${picked.grams} g piece was taken out`); setPicked(null); setReason(''); void load(); onChanged();
    } catch (e) { notify((e as Error).message); } finally { setBusy(false); }
  }

  return <div className="pieces-panel">
    <p className="hint">{item.name} is stocked piece by piece: each piece is weighed when it comes in, and the till sells a steak by picking its piece.</p>
    <h3>In stock: {pieces.length} piece{pieces.length === 1 ? '' : 's'}{pieces.length ? ` · ${total.toLocaleString('en-PH')} g` : ''}</h3>
    {pieces.length ? <ul className="piece-list">{pieces.map((p) => <li key={p.id}>
      <button type="button" className={`chip ${picked?.id === p.id ? 'active' : ''}`} aria-pressed={picked?.id === p.id} onClick={() => setPicked(picked?.id === p.id ? null : p)}>{p.grams} g</button>
    </li>)}</ul> : <p className="hint">No pieces recorded yet.</p>}
    {picked && <div className="pieces-panel">
      <strong>Take out the {picked.grams} g piece (#{picked.id})</strong>
      <div className="reason-chips">{REASONS.map((r) => <button type="button" key={r} className={`chip ${reason === r ? 'active' : ''}`} onClick={() => setReason(r)}>{r}</button>)}</div>
      <label>Reason<input value={reason} maxLength={120} onChange={(e) => setReason(e.target.value)} placeholder="Why it won't be sold"/></label>
      <div className="sheet-actions"><button type="button" className="btn ghost" onClick={() => setPicked(null)}>Keep it</button><button type="button" className="btn danger" disabled={busy || !reason.trim()} onClick={() => void takeOut()}>Take out</button></div>
    </div>}
    <h3>Pieces came in</h3>
    <label>How many pieces?<input inputMode="numeric" maxLength={3} value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, ''))} placeholder="e.g. 4"/></label>
    {n > 0 && <div className="piece-weights">{weights.map((w, i) => <label key={i}>Piece {i + 1} (grams)<input inputMode="numeric" maxLength={4} value={w} placeholder="g" onChange={(e) => { const v = e.target.value.replace(/\D/g, ''); setWeights((all) => all.map((x, j) => (j === i ? v : x))); }}/></label>)}</div>}
    {needCode && <StaffCode value={code} onChange={setCode}/>}
    <div className="sheet-actions"><button type="button" className="btn ghost" onClick={onClose}>Done</button><button type="button" className="btn primary" disabled={busy || !ready} onClick={() => void addPieces()}>{n ? `Save ${n} piece${n === 1 ? '' : 's'}` : 'Save pieces'}</button></div>
  </div>;
}
