import { useMemo, useState } from 'react';
import { diningRequest } from '../dining-store';
import { groupMenu } from '../pos/menuGroups';
import { money } from '../shared/format';
import type { MenuItem } from '../shared/types';

// The owner edits a drink and all its sizes in one place: rename it, change each size's price, mark a size sold
// out, add a size or take one off. Each size is its own menu item ("Iced Latte (16oz)") so the right price reaches
// the cart and receipt; the tills show the sizes on one card. A new drink can copy the sizes of another.
type Row = { key: string; id?: number; size: string; price: string; available: boolean };
export type DrinkGroup = { name: string; category: string; items: { item: MenuItem; variant: string }[] };
const COMMON = ['12oz', '16oz', '20oz'];
let next = 0;
const rowOf = (size = '', price = '', id?: number, available = true): Row => ({ key: `r${++next}`, id, size, price, available });

// Drinks as the tills show them: one entry per drink, with its sizes. A drink sold in one size keeps that size's
// name ("Iced Tea (16oz)" alone is Iced Tea in 16oz), so more sizes can be added to it.
const VARIANT = /^(.*\S)\s*\(([^()]+)\)\s*$/;
export function drinkGroups(menu: MenuItem[]): DrinkGroup[] {
  return groupMenu(menu).map((g) => {
    if (g.items.length > 1) return { name: g.name, category: g.items[0].item.category, items: g.items };
    const item = g.items[0].item, m = item.name.match(VARIANT);
    return { name: m ? m[1] : item.name, category: item.category, items: [{ item, variant: m ? m[2] : '' }] };
  });
}

export function DrinkSizesEditor({ drink, menu, onClose, onSaved }: { drink: DrinkGroup | null; menu: MenuItem[]; onClose: () => void; onSaved: () => Promise<void> | void }) {
  const [name, setName] = useState(drink?.name ?? ''), [category, setCategory] = useState(drink?.category ?? '');
  const [rows, setRows] = useState<Row[]>(() => drink ? drink.items.map(({ item, variant }) => rowOf(variant, (item.price_cents / 100).toString(), item.id, !!item.available)) : [rowOf('16oz'), rowOf('20oz')]);
  const [error, setError] = useState(''), [saving, setSaving] = useState(false);
  const categories = useMemo(() => [...new Set(menu.map((m) => m.category))].sort(), [menu]);
  const sized = useMemo(() => drinkGroups(menu).filter((g) => g.items.length > 1), [menu]);
  const set = (key: string, change: Partial<Row>) => setRows((r) => r.map((x) => x.key === key ? { ...x, ...change } : x));
  const addSize = () => setRows((r) => [...r, rowOf(COMMON.find((c) => !r.some((x) => x.size.toLowerCase() === c)) ?? '')]);
  // A new drink copies another drink's sizes and prices, ready to change.
  const copyFrom = (key: string) => { const g = sized.find((x) => `${x.category}|${x.name}` === key); if (g) { setRows(g.items.map(({ item, variant }) => rowOf(variant, (item.price_cents / 100).toString()))); if (!category) setCategory(g.category); } };
  const retired = drink ? drink.items.filter(({ item }) => !rows.some((r) => r.id === item.id)) : [];
  async function save() {
    setError('');
    const sizes = rows.map((r) => ({ ...(r.id ? { id: r.id } : {}), size: rows.length === 1 && !r.size.trim() ? '' : r.size.trim(), price_cents: Math.round(Number(r.price) * 100), available: r.available }));
    if (!name.trim() || !category.trim()) return setError('Give the drink a name and a category');
    if (sizes.some((s) => !(s.price_cents > 0))) return setError('Enter a price for every size');
    setSaving(true);
    try {
      await diningRequest('/menu-sizes', { ...(drink ? { oldName: drink.name, oldCategory: drink.category } : {}), name: name.trim(), category: category.trim(), sizes }, 'PUT');
      await onSaved(); onClose();
    } catch (e) { setError((e as Error).message); setSaving(false); }
  }
  return <form className="dining-form drink-sizes" onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <h3>{drink ? `Sizes · ${drink.name}` : 'New drink with sizes'}</h3>
    <label>Drink name<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} placeholder="Iced Spanish Latte"/></label>
    <label>Category<input value={category} onChange={(e) => setCategory(e.target.value)} required maxLength={80} list="drink-categories"/><datalist id="drink-categories">{categories.map((c) => <option key={c} value={c}/>)}</datalist></label>
    {!drink && sized.length > 0 && <label>Copy sizes from<select defaultValue="" onChange={(e) => copyFrom(e.target.value)}><option value="">Choose a drink…</option>{sized.map((g) => <option key={`${g.category}|${g.name}`} value={`${g.category}|${g.name}`}>{g.name} · {g.items.map((i) => i.variant).join(' / ')}</option>)}</select></label>}
    <table className="size-rows"><thead><tr><th>Size</th><th>Price (₱)</th><th>On sale</th><th/></tr></thead><tbody>
      {rows.map((r) => <tr key={r.key}>
        <td><input aria-label="Size" value={r.size} list="common-sizes" placeholder={rows.length === 1 ? 'One size' : '16oz'} maxLength={16} onChange={(e) => set(r.key, { size: e.target.value })}/></td>
        <td><input aria-label={`Price ${r.size}`} type="number" step="0.01" min="0.01" required value={r.price} onChange={(e) => set(r.key, { price: e.target.value })}/></td>
        <td><label className="check"><input type="checkbox" checked={r.available} onChange={(e) => set(r.key, { available: e.target.checked })}/> {r.available ? 'Yes' : 'Sold out'}</label></td>
        <td><button type="button" className="link" aria-label={`Take off ${r.size || 'this size'}`} disabled={rows.length === 1} onClick={() => setRows((x) => x.filter((y) => y.key !== r.key))}>Remove</button></td>
      </tr>)}
    </tbody></table>
    <datalist id="common-sizes">{COMMON.map((c) => <option key={c} value={c}/>)}</datalist>
    <button type="button" className="btn" onClick={addSize} disabled={rows.length >= 8}>+ Add a size</button>
    <p className="hint">{rows.length === 1 ? 'One size: leave the size blank to sell it as just the drink name.' : `The till shows ${name || 'the drink'} on one card with a button for each size: ${rows.map((r) => `${r.size || '?'} ${r.price ? money(Math.round(Number(r.price) * 100)) : ''}`).join(' · ')}`}</p>
    {retired.length > 0 && <p className="status warn">Saving takes {retired.map(({ item }) => item.name).join(', ')} off the menu. Past receipts keep it.</p>}
    {error && <p className="status error" role="alert">{error}</p>}
    <div className="dining-actions"><button className="btn primary" disabled={saving}>{saving ? 'Saving…' : 'Save drink'}</button><button className="btn" type="button" onClick={onClose}>Cancel</button></div>
  </form>;
}
