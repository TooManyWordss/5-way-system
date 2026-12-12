import { app } from '../core/http.js';
import { db } from '../core/db.js';
import { inventoryItems, roundQty } from './stock.js';

// ---------- Inventory in detail ----------
// For the inventory office and the inspector: per item, what was used and how fast, what's left in days, what
// was received and what it cost, what was thrown away, and how counts compared with what the system expected.
// All from inventory_log: change is + for stock in, − for stock out; a count's change is counted − expected.
const OUT = ['sold', 'returned', 'prep', 'used', 'house']; // stock taken out by selling (returns put it back), prepping, using up, On the house
const DAY_MS = 86_400_000;
const localDay = (iso) => new Date(iso).toLocaleDateString('en-CA');
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const money = (qty, cost) => (cost == null ? null : Math.round(qty * cost));

export function inventoryInsights(days = 30, cover = 7) {
  const since = new Date(Date.now() - days * DAY_MS).toISOString();
  const sums = new Map();
  for (const r of db.prepare(`SELECT item_id, kind, SUM(change) AS total, COUNT(*) AS n FROM inventory_log WHERE at >= ? GROUP BY item_id, kind`).all(since)) {
    if (!sums.has(r.item_id)) sums.set(r.item_id, {});
    sums.get(r.item_id)[r.kind] = { total: r.total ?? 0, n: r.n };
  }
  const counts = db.prepare(
    `SELECT l.id, l.item_id, l.at, l.actor_name, l.actor, l.change, l.quantity_after, l.note, i.name, i.unit, i.cost_cents
       FROM inventory_log l JOIN inventory_items i ON i.id = l.item_id
      WHERE l.kind = 'count' AND l.at >= ? AND i.active = 1 ORDER BY l.id DESC`
  ).all(since).map((c) => ({ ...c, counted: c.quantity_after, expected: roundQty(c.quantity_after - c.change), variance: roundQty(c.change), variance_cents: money(c.change, c.cost_cents) }));
  const lastCount = new Map();
  for (const c of db.prepare("SELECT item_id, MAX(at) AS at FROM inventory_log WHERE kind = 'count' GROUP BY item_id").all()) lastCount.set(c.item_id, c.at);

  const items = inventoryItems().map((i) => {
    const s = sums.get(i.id) ?? {}, sum = (k) => s[k]?.total ?? 0;
    const used = roundQty(-OUT.reduce((t, k) => t + sum(k), 0));
    const perDay = used > 0 ? used / days : 0;
    const received = roundQty(sum('received') + sum('prepped'));
    const variance = roundQty(sum('count'));
    const toBuy = perDay > 0 || i.quantity < i.threshold ? Math.max(0, roundQty(perDay * cover + i.threshold - i.quantity)) : 0;
    return {
      id: i.id, name: i.name, unit: i.unit, kind: i.kind ?? 'ingredient', section: i.section, quantity: i.quantity, threshold: i.threshold, low: i.low,
      cost_cents: i.cost_cents ?? null, value_cents: money(i.quantity, i.cost_cents), used_in: i.used_in, updated_at: i.updated_at, updated_by: i.updated_by,
      used, sold: roundQty(-(sum('sold') + sum('returned'))), prep: roundQty(-sum('prep')), wasted: roundQty(-sum('used')),
      per_day: roundQty(perDay), days_left: perDay > 0 ? Math.round((i.quantity / perDay) * 10) / 10 : null,
      received, deliveries: s.received?.n ?? 0, spent_cents: money(sum('received'), i.cost_cents), wasted_cents: money(-sum('used'), i.cost_cents),
      counts: s.count?.n ?? 0, variance, variance_cents: money(variance, i.cost_cents), last_count: lastCount.get(i.id) ?? null,
      to_buy: toBuy, to_buy_cents: money(toBuy, i.cost_cents),
    };
  });
  const total = (k) => items.reduce((t, i) => t + (i[k] ?? 0), 0);
  return {
    days, cover, since,
    totals: {
      items: items.length, low: items.filter((i) => i.low).length, value_cents: total('value_cents'), spent_cents: total('spent_cents'),
      wasted_cents: total('wasted_cents'), variance_cents: total('variance_cents'), to_buy_cents: total('to_buy_cents'),
      to_buy: items.filter((i) => i.to_buy > 0).length, no_cost: items.filter((i) => i.cost_cents == null).length,
      running_out: items.filter((i) => i.days_left != null && i.days_left < cover).length,
    },
    items, counts,
  };
}

// One item: day by day, what came in and went out and where it ended, plus every change.
export function itemInsights(id, days = 30) {
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ? AND active = 1').get(id);
  if (!item) return null;
  const since = new Date(Date.now() - days * DAY_MS).toISOString();
  const log = db.prepare('SELECT * FROM inventory_log WHERE item_id = ? AND at >= ? ORDER BY id').all(id, since);
  const before = db.prepare('SELECT quantity_after FROM inventory_log WHERE item_id = ? AND at < ? ORDER BY id DESC LIMIT 1').get(id, since);
  const series = [];
  let level = before?.quantity_after ?? (log.length ? roundQty(log[0].quantity_after - log[0].change) : item.quantity);
  const byDay = new Map();
  for (const l of log) {
    const d = localDay(l.at);
    if (!byDay.has(d)) byDay.set(d, { in: 0, out: 0, wasted: 0, variance: 0, end: 0 });
    const day = byDay.get(d);
    if (l.kind === 'count') day.variance += l.change;
    else if (l.kind === 'used') day.wasted -= l.change;
    else if (OUT.includes(l.kind)) day.out -= l.change;
    else if (l.change > 0) day.in += l.change;
    day.end = l.quantity_after;
  }
  for (let t = Date.now() - (days - 1) * DAY_MS; t <= Date.now() + 1000; t += DAY_MS) {
    const d = new Date(t).toLocaleDateString('en-CA'), day = byDay.get(d);
    if (day) level = day.end;
    series.push({ date: d, in: roundQty(day?.in ?? 0), out: roundQty(day?.out ?? 0), wasted: roundQty(day?.wasted ?? 0), variance: roundQty(day?.variance ?? 0), level: roundQty(level) });
  }
  return { item: { ...item, low: item.quantity < item.threshold }, days, series, log: log.reverse() };
}

// The inspector, the cashier, the Developer and admin accounts (read only for the inventory office and viewers).
app.get('/api/inventory/insights', (req, res) => res.json(inventoryInsights(clamp(req.query.days, 1, 365, 30), clamp(req.query.cover, 1, 60, 7))));
app.get('/api/inventory/insights/:id', (req, res) => {
  const result = itemInsights(Number(req.params.id), clamp(req.query.days, 1, 365, 30));
  return result ? res.json(result) : res.status(404).json({ error: 'Item not found' });
});
