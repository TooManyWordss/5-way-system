import { useState } from 'react';
import { money } from '../shared/format';
import type { MenuItem } from '../shared/types';
import { Dialog } from '../shared/ui';

// Add-ons for one line of the order: the ones that go with a drink (or with food) first, and the rest a tap away.
// Each tap adds one, charged as its own line under the item and sent to the station making it.
export function AddonPicker({ line, drink, addons, qtyOf, onAdd, onRemove, onClose }: {
  line: string; drink: boolean; addons: MenuItem[]; qtyOf: (id: number) => number;
  onAdd: (addon: MenuItem) => void; onRemove: (addon: MenuItem) => void; onClose: () => void;
}) {
  const fits = (a: MenuItem) => a.addon_for === 'both' || a.addon_for === (drink ? 'drink' : 'food');
  const [all, setAll] = useState(false);
  const shown = all ? [...addons.filter(fits), ...addons.filter((a) => !fits(a))] : addons.filter(fits);
  const others = addons.length - addons.filter(fits).length;
  return <Dialog title={`Add-ons · ${line}`} onClose={onClose}>
    <div className="addon-picker">
      <p className="hint">{drink ? 'Drink add-ons' : 'Food add-ons'}. Tap to add one; each is charged on the bill.</p>
      <ul className="addon-list">{shown.map((a, n) => {
        const qty = qtyOf(a.id), off = !a.available;
        return <li key={a.id} className={`addon-row ${qty ? 'chosen' : ''} ${!fits(a) && (n === 0 || fits(shown[n - 1])) ? 'first-other' : ''}`}>
          <button type="button" className="addon-add" disabled={off} onClick={() => onAdd(a)} aria-label={`Add ${a.name}, ${money(a.price_cents)}`}>
            <span className="addon-name">{a.name}</span><span className="price">{off ? 'Sold out' : `+${money(a.price_cents)}`}</span>
          </button>
          {qty > 0 && <span className="qty"><button type="button" aria-label={`One fewer ${a.name}`} onClick={() => onRemove(a)}>−</button><span>{qty}</span><button type="button" aria-label={`One more ${a.name}`} disabled={off} onClick={() => onAdd(a)}>+</button></span>}
        </li>;
      })}</ul>
      {others > 0 && <button type="button" className="link" onClick={() => setAll(!all)}>{all ? 'Show only the usual add-ons' : `Show all add-ons (${others} more)`}</button>}
      <div className="sheet-actions"><button type="button" className="btn primary" onClick={onClose}>Done</button></div>
    </div>
  </Dialog>;
}
