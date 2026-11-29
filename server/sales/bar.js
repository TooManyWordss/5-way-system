import { totals as diningTotals } from '../../dining-domain.js';
import { currentStore, TAX_RATE } from '../core/config.js';
import { receiptLabel, requireRole, SELLERS, stationOf } from '../auth/sessions.js';
import { localDate, money } from '../core/dates.js';
import { db } from '../core/db.js';
import { app } from '../core/http.js';
import { logActivity } from './orders.js';
import { announceBar, findSellable } from './routes.js';
import { logPin, pinFor } from '../staff/pins.js';

// ---------- Bar orders: the barista sends, the cashier takes the money ----------
// The barista builds the order and sends it with their PIN. It waits on the cashier's "Bar orders" tab;
// nothing is charged or sent to the kitchen until the cashier takes payment (POST /api/orders with
// barOrderId and the cashier's PIN). Either side can cancel a waiting order with their own PIN.

const parse = (text, fallback = null) => { try { return text ? JSON.parse(text) : fallback; } catch { return fallback; } };
const itemName = (id) => db.prepare('SELECT name FROM menu_items WHERE id = ?').get(Number(id))?.name ?? 'Item';

// Today's bar orders, waiting ones first, with item names for the tills.
function barOrdersToday() {
  return db.prepare(
    `SELECT b.*, o.station, o.receipt_no FROM bar_orders b LEFT JOIN orders o ON o.id = b.order_id
      WHERE b.business_date = ? ORDER BY (b.status = 'waiting') DESC, b.id DESC`
  ).all(localDate()).map((b) => {
    const items = parse(b.items, []);
    return {
      id: b.id, created_at: b.created_at, staff_name: b.staff_name, customer: b.customer, status: b.status,
      total_cents: b.total_cents, closed_at: b.closed_at, closed_by: b.closed_by, cancel_reason: b.cancel_reason,
      order_id: b.order_id, receipt_label: b.receipt_no ? receiptLabel(b) : null,
      items, discount: parse(b.discount), lines: items.map((i) => ({ name: itemName(i.menuItemId), qty: i.qty })),
    };
  });
}

app.get('/api/bar-orders', requireRole(...SELLERS), (req, res) => res.json(barOrdersToday()));

app.post('/api/bar-orders', requireRole('barista'), (req, res) => {
  const { clientId, items } = req.body ?? {};
  if (typeof clientId !== 'string' || !clientId || clientId.length > 100) return res.status(400).json({ error: 'clientId is required' });
  const existing = db.prepare('SELECT id FROM bar_orders WHERE client_id = ?').get(clientId);
  if (existing) return res.json(barOrdersToday().find((b) => b.id === existing.id) ?? { id: existing.id });
  if (!Array.isArray(items) || items.length === 0 || items.length > 60) return res.status(400).json({ error: 'Order has no items' });

  const lines = [];
  for (const { menuItemId, qty } of items) {
    const menuItem = findSellable.get(Number(menuItemId));
    if (!menuItem) return res.status(400).json({ error: `Item ${menuItemId} is not on the menu` });
    if (menuItem.unavailable_since) return res.status(400).json({ error: `${menuItem.name} is marked unavailable` });
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) return res.status(400).json({ error: `Invalid quantity for ${menuItem.name}` });
    lines.push({ menuItem, qty });
  }
  const discount = currentStore() === 'ambiente' ? req.body?.discount ?? null : null;
  let bill;
  try { bill = diningTotals({ discount, submissions: [{ lines: lines.map((l) => ({ qty: l.qty, unit_price_cents: l.menuItem.price_cents })) }] }, TAX_RATE); }
  catch (e) { return res.status(400).json({ error: e.message }); }

  const barista = pinFor(req, req.body?.pin, 'barista', 'bar-order');
  const sender = barista ?? req.staff;
  const customer = typeof req.body?.customer === 'string' && req.body.customer.trim() ? req.body.customer.trim().slice(0, 40) : null;
  const now = new Date();
  const id = Number(db.prepare(
    `INSERT INTO bar_orders (client_id, created_at, business_date, staff_id, staff_name, customer, items, discount, total_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(clientId, now.toISOString(), localDate(now), sender?.id ?? null, sender?.name ?? null, customer,
    JSON.stringify(lines.map((l) => ({ menuItemId: l.menuItem.id, qty: l.qty }))), discount ? JSON.stringify(discount) : null,
    bill.total_cents).lastInsertRowid);

  const summary = lines.map((l) => `${l.qty}× ${l.menuItem.name}`).join(', ');
  if (barista) logPin(req.role, barista, 'bar-order', 'ok', null, `Sent to the cashier: ${summary} (${money(bill.total_cents)})`);
  logActivity({ role: req.role, staff: sender }, 'bar.sent', `Sent a bar order to the cashier: ${summary} (${money(bill.total_cents)})`);
  announceBar();
  res.status(201).json(barOrdersToday().find((b) => b.id === id));
});

// The barista cancels a mistake, or the cashier rejects an order the customer didn't pay for.
app.post('/api/bar-orders/:id/cancel', requireRole(...SELLERS), (req, res) => {
  const bar = db.prepare('SELECT * FROM bar_orders WHERE id = ?').get(Number(req.params.id));
  if (!bar) return res.status(404).json({ error: 'That bar order was not found' });
  if (bar.status !== 'waiting') return res.status(409).json({ error: `That bar order was already ${bar.status === 'confirmed' ? 'paid' : 'cancelled'}` });
  const atBar = stationOf(req, req.body?.station) === 'barista';
  const action = atBar ? 'bar-cancel' : 'bar-reject';
  const who = pinFor(req, req.body?.pin, atBar ? 'barista' : 'pos', action);
  const by = who ?? req.staff;
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim().slice(0, 120) : null;
  const done = db.prepare("UPDATE bar_orders SET status = 'cancelled', closed_at = ?, closed_by = ?, cancel_reason = ? WHERE id = ? AND status = 'waiting'")
    .run(new Date().toISOString(), by?.name ?? (atBar ? 'Barista' : 'Cashier'), reason, bar.id);
  if (!done.changes) return res.status(409).json({ error: 'That bar order was just paid or cancelled on another till' });
  const text = `${atBar ? 'Cancelled' : 'Rejected'} the bar order from ${bar.staff_name ?? 'the bar'} (${money(bar.total_cents)})${reason ? `: ${reason}` : ''}`;
  if (who) logPin(req.role, who, action, 'ok', null, text);
  logActivity({ role: req.role, staff: by }, atBar ? 'bar.cancelled' : 'bar.rejected', text);
  announceBar();
  res.json({ ok: true });
});
