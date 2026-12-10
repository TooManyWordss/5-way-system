import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../shared/api';
import { money, time } from '../shared/format';
import { Dialog } from '../shared/ui';

// ---------- The cashier edits the menu ----------
// Change an existing item's price or add a new item. Each change asks "Are you sure?", then the cashier's staff
// code; the till can't change that item's price again for 48 hours, and everyone with admin access is alerted.
type Item = { id: number; name: string; category: string; price_cents: number; per_grams: number | null; locked_until: string | null };
type Pending = { kind: 'price'; item: Item; priceCents: number } | { kind: 'add'; name: string; category: string; priceCents: number; sendsToKitchen: boolean; description: string };
type Signed = (title: string, label: string, run: (code: string) => void) => void;
const cents = (text: string) => Math.round(Number(text) * 100);
const until = (iso: string) => { const d = new Date(iso), h = Math.ceil((d.getTime() - Date.now()) / 3_600_000); return `${d.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', weekday: 'short', month: 'short', day: 'numeric' })} ${time(iso)} (${h} h)`; };

export function TillMenu({ signed, notify }: { signed: Signed; notify: (text: string) => void }) {
  const [items, setItems] = useState<Item[]>([]), [hours, setHours] = useState(48), [query, setQuery] = useState(''), [editing, setEditing] = useState<Item | null>(null), [adding, setAdding] = useState(false), [pending, setPending] = useState<Pending | null>(null), [busy, setBusy] = useState(false), [draft, setDraft] = useState<number | null>(null), [sure, setSure] = useState(false), [addDraft, setAddDraft] = useState<Extract<Pending, { kind: 'add' }> | null>(null);
  const load = useCallback(async () => { try { const d = await api<{ cooldownHours: number; items: Item[] }>('/api/pos/menu'); setItems(d.items); setHours(d.cooldownHours); } catch (e) { notify((e as Error).message); } }, [notify]);
  useEffect(() => { void load(); const live = () => void load(); window.addEventListener('dining.live', live); return () => window.removeEventListener('dining.live', live); }, [load]);
  const shown = useMemo(() => items.filter((i) => `${i.name} ${i.category}`.toLowerCase().includes(query.toLowerCase())), [items, query]);
  const categories = useMemo(() => [...new Set(items.map((i) => i.category))].sort(), [items]);

  function askPrice(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); if (!editing) return; const priceCents = cents(String(new FormData(e.currentTarget).get('price')));
    if (!(priceCents > 0)) return notify('Enter a valid price');
    if (priceCents === editing.price_cents) return notify(`${editing.name} is already ${money(priceCents)}`);
    setDraft(priceCents); setSure(true); setPending({ kind: 'price', item: editing, priceCents });
  }
  function askAdd(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const f = new FormData(e.currentTarget), priceCents = cents(String(f.get('price')));
    if (!(priceCents > 0)) return notify('Enter a valid price');
    setSure(true); setPending({ kind: 'add', name: String(f.get('name')).trim(), category: String(f.get('category')).trim(), priceCents, sendsToKitchen: f.has('kitchen'), description: String(f.get('description') ?? '') });
  }
  // "Are you sure?" → yes → the staff code → saved.
  function confirmed() {
    // The edit window closes while the code is asked; it comes back (with what was typed) if saving fails.
    const p = pending; if (!p) return; setSure(false); setPending(null);
    if (p.kind === 'add') { setAddDraft(p); setAdding(false); } else setEditing(null);
    signed(p.kind === 'price' ? `Change ${p.item.name}’s price` : `Add ${p.name}`, p.kind === 'price' ? 'Change price' : 'Add to the menu', async (code) => {
      setBusy(true);
      try {
        const sign = code ? { staffCode: code } : {};
        if (p.kind === 'price') { await api(`/api/pos/menu/${p.item.id}/price`, { method: 'POST', body: { priceCents: p.priceCents, ...sign } }); notify(`${p.item.name} is now ${money(p.priceCents)}. The admins were told.`); }
        else { await api('/api/pos/menu/items', { method: 'POST', body: { name: p.name, category: p.category, priceCents: p.priceCents, sendsToKitchen: p.sendsToKitchen, description: p.description, ...sign } }); notify(`${p.name} added at ${money(p.priceCents)}. The admins were told.`); setAdding(false); setAddDraft(null); }
        void load();
      } catch (e) { notify((e as Error).message); void load(); if (p.kind === 'add') setAdding(true); else setEditing({ ...p.item }); } finally { setBusy(false); }
    });
  }

  return <div className="view till-menu">
    <div className="tools"><input className="search" type="search" placeholder="Find a menu item" value={query} onChange={(e) => setQuery(e.target.value)} /><button className="btn primary" onClick={() => { setAdding(true); setAddDraft(null); setEditing(null); }}>+ Add a menu item</button></div>
    <p className="hint">Tap an item to change its price. Every change asks “Are you sure?” and your staff code, is sent to everyone with admin access, and locks that item’s price on the till for {hours} hours.</p>
    <div className="till-menu-list">{shown.map((i) => <button key={i.id} className={`till-menu-item${i.locked_until ? ' locked' : ''}`} onClick={() => { setEditing(i); setDraft(null); setAdding(false); }}>
      <span className="till-menu-name">{i.name}<small>{i.category}{i.per_grams ? ` · per ${i.per_grams} g` : ''}</small></span><strong>{money(i.price_cents)}</strong>{i.locked_until && <small className="till-menu-lock">🔒 until {until(i.locked_until)}</small>}</button>)}</div>
    {!shown.length && <p className="hint">No menu items match.</p>}

    {editing && !pending && <Dialog title={editing.name} onClose={() => setEditing(null)}>
      {editing.locked_until ? <><p className="confirm-text">This price was changed at the till less than {hours} hours ago. It can be changed again from <strong>{until(editing.locked_until)}</strong>.</p><p className="hint">An admin can still change it from the admin panel.</p><div className="sheet-actions"><button className="btn" onClick={() => setEditing(null)}>Close</button></div></>
        : <form onSubmit={askPrice}><p className="hint">{editing.category} · now {money(editing.price_cents)}{editing.per_grams ? ` per ${editing.per_grams} g` : ''}</p><label>New price (₱)<input name="price" type="number" step="0.01" min="0.01" inputMode="decimal" required autoFocus defaultValue={((draft ?? editing.price_cents) / 100).toFixed(2)} /></label><div className="sheet-actions"><button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button><button className="btn primary" disabled={busy}>Save price</button></div></form>}
    </Dialog>}
    {adding && !pending && <Dialog title="Add a menu item" onClose={() => setAdding(false)}><form onSubmit={askAdd}>
      <label>Name<input name="name" required maxLength={60} autoFocus defaultValue={addDraft?.name} /></label>
      <label>Category<input name="category" required maxLength={30} list="till-menu-categories" defaultValue={addDraft?.category} /><datalist id="till-menu-categories">{categories.map((c) => <option key={c} value={c} />)}</datalist></label>
      <label>Price (₱)<input name="price" type="number" step="0.01" min="0.01" inputMode="decimal" required defaultValue={addDraft ? (addDraft.priceCents / 100).toFixed(2) : undefined} /></label>
      <label className="check"><input type="checkbox" name="kitchen" defaultChecked={addDraft?.sendsToKitchen ?? true} /> The kitchen prepares it</label>
      <label>Description (optional)<textarea name="description" rows={2} maxLength={600} defaultValue={addDraft?.description} /></label>
      <div className="sheet-actions"><button type="button" className="btn" onClick={() => setAdding(false)}>Cancel</button><button className="btn primary" disabled={busy}>Add to the menu</button></div>
    </form></Dialog>}
    {pending && sure && <Dialog title="Are you sure?" onClose={() => { setSure(false); setPending(null); }}>
      <p className="confirm-text">{pending.kind === 'price' ? <>Change <strong>{pending.item.name}</strong> from {money(pending.item.price_cents)} to <strong>{money(pending.priceCents)}</strong>?</> : <>Add <strong>{pending.name}</strong> ({pending.category}) to the menu at <strong>{money(pending.priceCents)}</strong>?</>}</p>
      <p className="hint">Everyone with admin access will be told, and the till can’t change this price again for {hours} hours.</p>
      <div className="sheet-actions"><button className="btn" onClick={() => { setSure(false); setPending(null); }}>No, go back</button><button className="btn primary" onClick={confirmed}>Yes, I’m sure</button></div>
    </Dialog>}
  </div>;
}
