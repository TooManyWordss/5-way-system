import { db } from '../core/db.js';

// ---------- Table visits: each party at a table, for the owner's Sales & orders ----------
// A visit is every order rung up for one party: the same table and the same seating time (a takeout tab counts as
// its own table). For each: when they came in and left, what they had, what they paid and the profit on it.
// Profit = sales without the tax, less what the ingredients cost. An ingredient's cost is the stock item's cost per
// unit (entered in Inventory) times the amount the dish's recipe uses, at today's costs. A dish without a recipe, or
// with an ingredient whose cost isn't entered, has no known cost: it's counted in `uncosted` and left out of the cost.

// What one of each menu item costs in ingredients, in centavos, or null when it can't be known (an ingredient
// without a cost, or a recipe amount of 0, which means the amount isn't entered yet).
function unitCosts() {
  const costs = new Map();
  for (const r of db.prepare(
    `SELECT r.menu_item_id, r.qty, i.cost_cents FROM menu_recipes r JOIN inventory_items i ON i.id = r.inventory_item_id`).all()) {
    const known = costs.has(r.menu_item_id) ? costs.get(r.menu_item_id) : 0;
    costs.set(r.menu_item_id, known == null || r.cost_cents == null || !r.qty ? null : known + r.qty * r.cost_cents);
  }
  return costs;
}

// Food in: when the order went in (to the kitchen and bar). Food out: when it was served, that is when the last of
// its kitchen and bar items was marked ready. `serving` while some are still being made; `no_prep` when nothing on it
// needed making (bottled drinks and the like), so it was out at once.
function foodTimes(o) {
  const made = o.items.filter((i) => i.sends_to_kitchen && i.qty > 0);
  if (!made.length) return { food_in: o.created_at, food_out: o.created_at, serving: false, no_prep: true };
  const waiting = made.some((i) => !i.kitchen_ready_at);
  return { food_in: o.created_at, food_out: waiting ? null : made.reduce((t, i) => (i.kitchen_ready_at > t ? i.kitchen_ready_at : t), ''), serving: waiting, no_prep: false };
}

// Everything else on the day: sales paid at the counter with no table or takeout tab (the sheet's other tab).
export function counterSales(orders) {
  return orders.filter((o) => o.table_id == null && !o.visit_id && o.status !== 'voided').map((o) => ({
    label: o.receipt_label ?? String(o.receipt_no), station: o.station, at: o.created_at, ...foodTimes(o), staff_name: o.staff_name ?? null,
    items: o.items.filter((i) => i.qty > 0).map((i) => ({ name: i.name, qty: i.qty })), total_cents: o.total_cents, payment_method: o.payment_method ?? 'cash',
  })).sort((a, b) => (a.at < b.at ? -1 : 1));
}

// `orders` are one day's orders with their items (see attachItems), newest first.
export function tableVisits(orders) {
  const costs = unitCosts(), visits = new Map();
  const kinds = new Map(db.prepare('SELECT id, kind FROM floor_tables').all().map((t) => [t.id, t.kind]));
  // A party from the Unpaid tabs screen has one receipt, made when they pay; its table and times are on the visit.
  const dining = (id) => { try { return JSON.parse(db.prepare('SELECT document FROM dining_visits WHERE id = ?').get(id)?.document ?? 'null'); } catch { return null; } };
  for (const o of orders) {
    if (o.status === 'voided') continue;
    const tab = o.table_id == null && o.visit_id ? dining(o.visit_id) : null;
    if (o.table_id == null && !tab) continue; // a counter sale: no table
    const key = tab ? `visit|${o.visit_id}` : `${o.table_id}|${o.seated_at ?? o.created_at}`;
    let v = visits.get(key);
    if (!v) {
      v = tab
        ? { key, table_id: null, table_name: tab.table_name ?? 'Unpaid tab', takeout: false, guests: tab.guests ?? null, customer_tag: null,
          time_in: tab.arrived_at ?? o.created_at, time_out: null, still_seated: false }
        : { key, table_id: o.table_id, table_name: o.table_name, takeout: kinds.get(o.table_id) === 'takeout', guests: o.guests ?? null,
          customer_tag: o.customer_tag ?? null, time_in: o.seated_at ?? o.created_at, time_out: null, still_seated: false };
      Object.assign(v, { receipts: [], orders: [], waiters: new Set(), items: new Map(), sales_cents: 0, tax_cents: 0, cost_cents: 0, uncosted: 0 });
      visits.set(key, v);
    }
    v.receipts.push(o.receipt_label ?? String(o.receipt_no));
    // Each order is its own "food in → food out": an additional order later in the meal gets its own line.
    v.orders.push({ label: o.receipt_label ?? String(o.receipt_no), ...foodTimes(o), staff_name: o.staff_name ?? null, total_cents: o.total_cents });
    if (o.staff_name) v.waiters.add(o.staff_name);
    v.sales_cents += o.total_cents; v.tax_cents += o.tax_cents ?? 0;
    if (o.guests != null) v.guests = Math.max(v.guests ?? 0, o.guests);
    const out = tab ? tab.released_at ?? tab.settled_at ?? o.created_at : o.billed_out_at;
    if (out) { if (!v.time_out || out > v.time_out) v.time_out = out; } else v.still_seated = true;
    for (const i of o.items) {
      if (!i.qty) continue;
      const line = v.items.get(i.name) ?? { name: i.name, qty: 0, sales_cents: 0 };
      line.qty += i.qty; line.sales_cents += i.qty * i.unit_price_cents; v.items.set(i.name, line);
      const unit = costs.get(i.menu_item_id);
      if (unit == null) v.uncosted += i.qty; else v.cost_cents += unit * i.qty;
    }
  }
  return [...visits.values()].map((v) => {
    const cost = Math.round(v.cost_cents);
    return { ...v, time_out: v.still_seated ? null : v.time_out, receipts: v.receipts.reverse(), orders: v.orders.reverse(), waiters: [...v.waiters], items: [...v.items.values()],
      cost_cents: cost, profit_cents: v.sales_cents - v.tax_cents - cost,
      minutes: v.still_seated || !v.time_out ? null : Math.max(0, Math.round((Date.parse(v.time_out) - Date.parse(v.time_in)) / 60000)) };
  }).sort((a, b) => (a.time_in < b.time_in ? 1 : -1));
}
