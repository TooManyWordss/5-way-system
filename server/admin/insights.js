import { app } from '../core/http.js';
import { db } from '../core/db.js';
import { money } from '../core/dates.js';
import { inventoryInsights } from '../inventory/insights.js';

// ---------- Overview: suggestions, and statistics per item and per category ----------
// Compares the chosen period (last 7–90 days) with the one before it. Suggestions are plain rules over the
// numbers: menu performance, stock and waste, busy hours and the kitchen, voids and discounts.
const DAY_MS = 86_400_000;
const pct = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 100) : null);
const share = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);
const list = (names, max = 4) => names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
const hourLabel = (h) => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MANILA = "'+8 hours'";

function itemSales(from, to) {
  return db.prepare(
    `SELECT oi.menu_item_id AS id, SUM(oi.qty) AS qty, SUM(oi.qty * oi.unit_price_cents) AS revenue_cents, COUNT(DISTINCT o.id) AS orders
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.created_at >= ? AND o.created_at < ? AND o.status = 'paid' GROUP BY oi.menu_item_id`
  ).all(from, to);
}

export function overviewInsights(days = 30) {
  const end = new Date(), start = new Date(end.getTime() - days * DAY_MS), prevStart = new Date(start.getTime() - days * DAY_MS);
  const [from, to, prevFrom] = [start.toISOString(), end.toISOString(), prevStart.toISOString()];
  const menu = db.prepare("SELECT id, name, category, price_cents, active, status FROM menu_items").all();
  const byId = new Map(menu.map((m) => [m.id, m]));
  const now = new Map(itemSales(from, to).map((r) => [r.id, r])), before = new Map(itemSales(prevFrom, from).map((r) => [r.id, r]));
  const voidedQty = new Map(db.prepare(
    `SELECT oi.menu_item_id AS id, SUM(oi.qty) AS qty FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.created_at >= ? AND o.created_at < ? AND o.status = 'voided' GROUP BY oi.menu_item_id`).all(from, to).map((r) => [r.id, r.qty]));
  const kitchen = new Map(db.prepare(
    `SELECT oi.menu_item_id AS id, AVG((julianday(oi.kitchen_ready_at) - julianday(o.created_at)) * 1440) AS minutes, COUNT(*) AS n
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.created_at >= ? AND o.created_at < ? AND o.status = 'paid' AND oi.kitchen_ready_at IS NOT NULL AND oi.kitchen_ready_at > o.created_at
      GROUP BY oi.menu_item_id`).all(from, to).map((r) => [r.id, r]));
  const recipes = new Set(db.prepare('SELECT DISTINCT menu_item_id AS id FROM menu_recipes WHERE qty > 0').all().map((r) => r.id));
  const total = [...now.values()].reduce((t, r) => t + r.revenue_cents, 0), prevTotal = [...before.values()].reduce((t, r) => t + r.revenue_cents, 0);

  // Every item on the menu now, plus anything sold in the period that has since left the menu.
  const ids = new Set([...menu.filter((m) => m.active && m.status === 'approved').map((m) => m.id), ...now.keys()]);
  const items = [...ids].map((id) => {
    const m = byId.get(id) ?? { name: `#${id}`, category: 'Other', price_cents: 0, active: 0 }, n = now.get(id), b = before.get(id), k = kitchen.get(id);
    return {
      id, name: m.name, category: m.category, price_cents: m.price_cents, on_menu: !!m.active && m.status === 'approved',
      qty: n?.qty ?? 0, revenue_cents: n?.revenue_cents ?? 0, orders: n?.orders ?? 0, share: share(n?.revenue_cents ?? 0, total),
      prev_qty: b?.qty ?? 0, prev_revenue_cents: b?.revenue_cents ?? 0, trend: pct(n?.revenue_cents ?? 0, b?.revenue_cents ?? 0),
      per_day: Math.round(((n?.qty ?? 0) / days) * 10) / 10, voided: voidedQty.get(id) ?? 0,
      kitchen_minutes: k && k.n >= 3 ? Math.round(k.minutes) : null, has_recipe: recipes.has(id),
    };
  }).sort((a, b) => b.revenue_cents - a.revenue_cents || b.qty - a.qty);
  items.forEach((i, n) => { i.rank = i.qty ? n + 1 : null; });

  const cats = new Map();
  for (const i of items) {
    if (!cats.has(i.category)) cats.set(i.category, { category: i.category, items: 0, sold_items: 0, qty: 0, revenue_cents: 0, prev_revenue_cents: 0, voided: 0, top: null });
    const c = cats.get(i.category);
    c.items += i.on_menu ? 1 : 0; c.sold_items += i.qty ? 1 : 0; c.qty += i.qty; c.revenue_cents += i.revenue_cents; c.prev_revenue_cents += i.prev_revenue_cents; c.voided += i.voided;
    if (i.qty && (!c.top || i.revenue_cents > c.top.revenue_cents)) c.top = { name: i.name, revenue_cents: i.revenue_cents };
  }
  const categories = [...cats.values()].map((c) => ({ ...c, share: share(c.revenue_cents, total), trend: pct(c.revenue_cents, c.prev_revenue_cents), avg_item_cents: c.sold_items ? Math.round(c.revenue_cents / c.sold_items) : 0 }))
    .sort((a, b) => b.revenue_cents - a.revenue_cents);

  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, revenue_cents: 0 }));
  for (const r of db.prepare(`SELECT CAST(strftime('%H', created_at, ${MANILA}) AS INTEGER) AS h, COUNT(*) AS orders, SUM(total_cents) AS revenue_cents FROM orders WHERE created_at >= ? AND created_at < ? AND status = 'paid' GROUP BY h`).all(from, to)) Object.assign(hours[r.h], { orders: r.orders, revenue_cents: r.revenue_cents });
  const weekdays = DAYS.map((day, d) => ({ day, orders: 0, revenue_cents: 0, d }));
  for (const r of db.prepare(`SELECT CAST(strftime('%w', created_at, ${MANILA}) AS INTEGER) AS d, COUNT(*) AS orders, SUM(total_cents) AS revenue_cents FROM orders WHERE created_at >= ? AND created_at < ? AND status = 'paid' GROUP BY d`).all(from, to)) Object.assign(weekdays[r.d], { orders: r.orders, revenue_cents: r.revenue_cents });

  const orders = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(status = 'voided'), 0) AS voided, COALESCE(SUM(CASE WHEN status = 'voided' THEN total_cents END), 0) AS voided_cents,
      COALESCE(SUM(CASE WHEN status = 'paid' THEN discount_cents END), 0) AS discount_cents, COALESCE(SUM(status = 'paid' AND discount_cents > 0), 0) AS discounted
      FROM orders WHERE created_at >= ? AND created_at < ? AND status IN ('paid', 'voided')`).get(from, to);
  const people = db.prepare(`SELECT COALESCE(staff_name, 'No name') AS name, COUNT(*) AS orders, COALESCE(SUM(status = 'voided'), 0) AS voided, COALESCE(SUM(CASE WHEN status = 'voided' THEN total_cents END), 0) AS voided_cents,
      COALESCE(SUM(CASE WHEN status = 'paid' THEN discount_cents END), 0) AS discount_cents, COALESCE(SUM(status = 'paid' AND discount_cents > 0), 0) AS discounted
      FROM orders WHERE created_at >= ? AND created_at < ? AND status IN ('paid', 'voided') GROUP BY staff_name ORDER BY orders DESC`).all(from, to);
  const stock = inventoryInsights(days, 7);

  // ----- Suggestions -----
  const tips = [];
  const tip = (area, level, title, detail) => tips.push({ area, level, title, detail });
  const sold = items.filter((i) => i.qty > 0), paidOrders = orders.n - orders.voided;
  if (!sold.length) tip('menu', 'info', 'No sales in this period yet', 'Suggestions appear once orders come in.');
  else {
    const top = sold[0];
    tip('menu', 'good', `${top.name} is your best seller`, `${money(top.revenue_cents)} (${top.share}% of sales, ${top.qty} sold). Keep it in stock and put it up front on the menu and on social media.`);
    const top5 = sold.slice(0, 5).reduce((t, i) => t + i.revenue_cents, 0);
    if (sold.length > 10 && share(top5, total) >= 50) tip('menu', 'info', `Five items bring ${share(top5, total)}% of sales`, `${list(sold.slice(0, 5).map((i) => i.name), 5)}. Running out of any of them hurts; pair them with slower items in combos.`);
    const rising = sold.filter((i) => i.trend != null && i.trend >= 30 && i.qty >= 5).sort((a, b) => b.trend - a.trend);
    if (rising.length) tip('menu', 'good', `Selling more: ${list(rising.map((i) => `${i.name} (+${i.trend}%)`), 3)}`, 'Make sure there is enough stock and prep for these.');
    const falling = items.filter((i) => i.on_menu && i.trend != null && i.trend <= -30 && i.prev_qty >= 5).sort((a, b) => a.trend - b.trend);
    if (falling.length) tip('menu', 'warn', `Selling less: ${list(falling.map((i) => `${i.name} (${i.trend}%)`), 3)}`, 'Check quality, price and how they are shown on the menu, or try them as a special.');
    const dead = items.filter((i) => i.on_menu && i.qty === 0 && i.price_cents > 0);
    if (dead.length) tip('menu', 'warn', `${dead.length} item${dead.length === 1 ? '' : 's'} sold nothing in ${days} days`, `${list(dead.map((i) => i.name), 6)}. Consider taking them off the menu or reworking them, so the kitchen stocks less.`);
    for (const c of categories.filter((c) => c.trend != null && c.prev_revenue_cents >= 100000)) {
      if (c.trend >= 25) tip('menu', 'good', `${c.category} is growing (+${c.trend}%)`, `${money(c.revenue_cents)} vs ${money(c.prev_revenue_cents)} the period before. A new item in this category is likely to sell.`);
      if (c.trend <= -25) tip('menu', 'warn', `${c.category} is down ${Math.abs(c.trend)}%`, `${money(c.revenue_cents)} vs ${money(c.prev_revenue_cents)} the period before.`);
    }
    if (prevTotal > 0) { const t = pct(total, prevTotal); tip('menu', t >= 0 ? 'good' : 'warn', `Sales ${t >= 0 ? 'up' : 'down'} ${Math.abs(t)}% on the ${days} days before`, `${money(total)} vs ${money(prevTotal)}.`); }
  }
  // Stock and waste
  const out = stock.items.filter((i) => i.days_left != null && i.days_left < 3).sort((a, b) => a.days_left - b.days_left);
  if (out.length) tip('stock', 'warn', `${out.length} stock item${out.length === 1 ? '' : 's'} will run out within 3 days`, list(out.map((i) => `${i.name} (${i.days_left} days)`), 5) + '. Order now.');
  const waste = stock.items.filter((i) => i.wasted > 0).sort((a, b) => (b.wasted_cents ?? 0) - (a.wasted_cents ?? 0) || b.wasted - a.wasted);
  if (waste.length) tip('stock', 'warn', `Used up or thrown away: ${list(waste.map((i) => `${i.name} (${i.wasted} ${i.unit})`), 3)}`, `${stock.totals.wasted_cents ? `${money(stock.totals.wasted_cents)} in ${days} days. ` : ''}Buy smaller amounts more often, or check storage.`);
  const short = stock.items.filter((i) => i.variance < 0).sort((a, b) => (a.variance_cents ?? 0) - (b.variance_cents ?? 0) || a.variance - b.variance);
  if (short.length) tip('stock', 'warn', `Counts came up short on ${short.length} item${short.length === 1 ? '' : 's'}`, `${list(short.map((i) => `${i.name} (${i.variance} ${i.unit})`), 4)}. Something left without being recorded: check recipes, portions and who has access.`);
  const noRecipe = sold.filter((i) => !i.has_recipe && i.qty >= 5).sort((a, b) => b.qty - a.qty);
  if (noRecipe.length) tip('stock', 'info', `${noRecipe.length} items sell without taking anything out of stock`, `${list(noRecipe.map((i) => i.name), 5)}. Add what each uses (Inventory → recipes) so stock follows sales.`);
  if (stock.totals.no_cost) tip('stock', 'info', `${stock.totals.no_cost} stock items have no cost`, 'Enter a cost per unit in Inventory to see stock value, waste and what to buy in pesos.');
  // Busy hours and the kitchen
  const busy = hours.filter((h) => h.orders > 0);
  if (busy.length >= 3) {
    const peak = [...busy].sort((a, b) => b.orders - a.orders).slice(0, 3).sort((a, b) => a.hour - b.hour);
    tip('hours', 'info', `Busiest hours: ${peak.map((h) => hourLabel(h.hour)).join(', ')}`, `${peak.reduce((t, h) => t + h.orders, 0)} of ${paidOrders} orders. Have your strongest cashier and an extra server on then, with prep done before.`);
    const open = busy.filter((h) => h.hour >= Math.min(...busy.map((b) => b.hour)) && h.hour <= Math.max(...busy.map((b) => b.hour)));
    const quiet = [...open].sort((a, b) => a.orders - b.orders).slice(0, 2).sort((a, b) => a.hour - b.hour);
    if (quiet.length) tip('hours', 'info', `Quietest hours: ${quiet.map((h) => hourLabel(h.hour)).join(', ')}`, 'A good time for a happy-hour or merienda promo, cleaning and prep, or fewer people on shift.');
    const days7 = weekdays.filter((d) => d.orders > 0);
    if (days7.length >= 4) {
      const best = [...days7].sort((a, b) => b.revenue_cents - a.revenue_cents)[0], worst = [...days7].sort((a, b) => a.revenue_cents - b.revenue_cents)[0];
      tip('hours', 'info', `${best.day}s are busiest, ${worst.day}s quietest`, `${money(best.revenue_cents)} vs ${money(worst.revenue_cents)} over the period. Plan staff and specials around it.`);
    }
  }
  const slow = items.filter((i) => i.kitchen_minutes != null && i.kitchen_minutes >= 20).sort((a, b) => b.kitchen_minutes - a.kitchen_minutes);
  if (slow.length) tip('hours', 'warn', `Slow from the kitchen: ${list(slow.map((i) => `${i.name} (${i.kitchen_minutes} min)`), 3)}`, 'Prep more of these ahead, or tell customers the wait when they order.');
  // Voids and discounts
  if (orders.n >= 20) {
    const rate = share(orders.voided, orders.n);
    if (orders.voided) tip('voids', rate >= 3 ? 'warn' : 'info', `${orders.voided} orders voided (${rate}%), ${money(orders.voided_cents)}`, rate >= 3 ? 'More than 3% of orders. Check the reasons in Activity history.' : 'Within the normal range.');
    const odd = people.filter((p) => p.orders >= 10 && p.voided >= 2 && share(p.voided, p.orders) >= Math.max(5, rate * 2));
    if (odd.length) tip('voids', 'warn', `High voids: ${list(odd.map((p) => `${p.name} (${p.voided} of ${p.orders})`), 3)}`, 'Much more than everyone else. Worth a look at what was voided and why.');
    const voidItems = items.filter((i) => i.voided >= 3).sort((a, b) => b.voided - a.voided);
    if (voidItems.length) tip('voids', 'info', `Most voided: ${list(voidItems.map((i) => `${i.name} (${i.voided})`), 3)}`, 'Often a sign of a mistake-prone button, a confusing name, or something running out.');
    if (orders.discount_cents) {
      tip('voids', 'info', `${money(orders.discount_cents)} given in discounts on ${orders.discounted} orders`, `${share(orders.discount_cents, total + orders.discount_cents)}% of sales before discounts.`);
      const giver = people.filter((p) => p.discounted >= 3).sort((a, b) => b.discount_cents - a.discount_cents)[0];
      if (giver && share(giver.discount_cents, orders.discount_cents) >= 60 && people.length > 1) tip('voids', 'warn', `${giver.name} gave ${share(giver.discount_cents, orders.discount_cents)}% of all discounts`, `${money(giver.discount_cents)} on ${giver.discounted} orders.`);
    }
  }
  const order = { warn: 0, good: 1, info: 2 };
  return { days, from, to, total_cents: total, prev_total_cents: prevTotal, orders: paidOrders, suggestions: tips.sort((a, b) => order[a.level] - order[b.level]), items, categories, hours, weekdays: weekdays.map(({ d, ...w }) => w), people };
}

app.get('/api/admin/insights', (req, res) => {
  const days = Math.min(90, Math.max(7, Math.round(Number(req.query.days) || 30)));
  res.json(overviewInsights(days));
});
