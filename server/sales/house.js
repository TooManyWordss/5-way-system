import { requireRole } from '../auth/sessions.js';
import { currentStore } from '../core/config.js';
import { dayRange } from '../core/dates.js';
import { db } from '../core/db.js';
import { app, askPrinter, handToTill, storeBroadcast } from '../core/http.js';
import { announceStock, applyRecipes, logStock } from '../inventory/stock.js';
import { powersOf } from '../owners/accounts.js';
import { readLines } from './routes.js';

// ---------- On the house ----------
// The cashier picks a table and the items and asks; any one admin with the 'house' right approves or
// declines in their own admin panel, and the first answer decides. Only then do the ingredients leave the stock, and the whole order prints on
// the cashier printer as an ON THE HOUSE ORDER. Nothing goes to the kitchen's or the barista's screen or printer,
// and it's never a sale: see house-schema.js.
const WAIT_MS = 12 * 3_600_000; // a request nobody answered is dropped, so it can't be approved days later
const approvers = () => db.prepare('SELECT id, name, admin_role, admin_powers FROM staff WHERE active = 1 AND admin_role IS NOT NULL ORDER BY name').all().filter((s) => powersOf(s).includes('house'));
const answersOf = (id) => db.prepare('SELECT staff_id, name, decision, at FROM house_answers WHERE house_id = ? ORDER BY at').all(id);
const dropOld = () => db.prepare("UPDATE house_orders SET status = 'cancelled', closed_at = ? WHERE status = 'pending' AND requested_at < ?").run(new Date().toISOString(), new Date(Date.now() - WAIT_MS).toISOString());
const load = (id) => db.prepare('SELECT * FROM house_orders WHERE id = ?').get(Number(id));

function view(h) {
  const answers = answersOf(h.id), items = JSON.parse(h.items);
  // While it waits: everyone who can approve. Afterwards: who answered.
  const people = h.status === 'pending' ? approvers().map((a) => ({ id: a.id, name: a.name, decision: null }))
    : answers.map((a) => ({ id: a.staff_id, name: a.name, decision: a.decision }));
  return { id: h.id, label: `H-${h.id}`, status: h.status, requested_at: h.requested_at, requested_by: h.requested_by, table_name: h.table_name, guests: h.guests,
    items: items.map((i) => ({ name: i.name, qty: i.qty, note: i.note, station: i.station, sends_to_kitchen: i.station ? 1 : 0 })),
    value_cents: items.reduce((n, i) => n + i.unit_price_cents * i.qty, 0), approvers: people, closed_at: h.closed_at, printed: !!h.printed_at };
}
const changed = (h) => storeBroadcast(['pos', 'admin']).emit('house.updated', { id: h.id, label: `H-${h.id}`, status: h.status, table_name: h.table_name });

// Inside the approval's transaction: the recipes' ingredients and any steak pieces leave the stock.
function takeFromStock(h) {
  const who = { role: 'pos', staff: h.requested_by ? { name: h.requested_by } : null }, note = `On the house H-${h.id} · ${h.table_name}`;
  const used = new Map(), pieces = new Map();
  for (const i of JSON.parse(h.items)) {
    used.set(i.menu_item_id, (used.get(i.menu_item_id) ?? 0) + i.qty);
    if (i.piece_id == null) continue;
    const piece = db.prepare("SELECT * FROM steak_pieces WHERE id = ? AND status = 'in_stock'").get(i.piece_id);
    if (!piece) throw Object.assign(new Error(`The ${i.name} piece was sold since this was asked for. Decline it and ask the cashier to send it again.`), { status: 409 });
    db.prepare("UPDATE steak_pieces SET status = 'removed', closed_at = ?, closed_by = ?, note = ? WHERE id = ?").run(new Date().toISOString(), h.requested_by, note, piece.id);
    pieces.set(piece.inventory_item_id, (pieces.get(piece.inventory_item_id) ?? 0) + 1);
  }
  const tell = [applyRecipes(who, used, note, 'house')];
  for (const [itemId, n] of pieces) {
    const before = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(itemId), after = { ...before, quantity: before.quantity - n };
    db.prepare('UPDATE inventory_items SET quantity = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(after.quantity, new Date().toISOString(), h.requested_by, itemId);
    logStock(who, after, 'house', -n, note);
    tell.push(() => announceStock(who, before, db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(itemId)));
  }
  return () => tell.forEach((f) => f());
}

// On the tablet holding the cashier printer, or else the first till that answers. That tablet reports back once it
// has really printed (/printed); until then the till shows "Not printed yet" with a Print button.
async function print(id, store) {
  const house = view(load(id));
  if (!await askPrinter('cashier', { slips: [], house }, store, 20_000)) await handToTill({ slips: [], house }, store, 20_000);
}

// ----- The till -----
app.get('/api/house-orders', requireRole('pos'), (req, res) => {
  dropOld();
  const [from] = dayRange();
  res.json({ approvers: approvers().map((a) => a.name), orders: db.prepare("SELECT * FROM house_orders WHERE status = 'pending' OR requested_at >= ? ORDER BY id DESC").all(from).map(view) });
});
app.post('/api/house-orders', requireRole('pos'), (req, res) => {
  const { clientId, items, table } = req.body ?? {};
  if (typeof clientId !== 'string' || !clientId || clientId.length > 100) return res.status(400).json({ error: 'clientId is required' });
  const sent = db.prepare('SELECT * FROM house_orders WHERE client_id = ?').get(clientId);
  if (sent) return res.json(view(sent));
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Order has no items' });
  const at = db.prepare('SELECT * FROM floor_tables WHERE id = ?').get(Number(table?.tableId));
  if (!at) return res.status(400).json({ error: 'Choose the table first' });
  const guests = Number.isInteger(table.guests) && table.guests >= 1 && table.guests <= 50 ? table.guests : null;
  if (!approvers().length) return res.status(409).json({ error: 'No admin is set to approve On the house orders yet. Ask the Developer to tick it in Staff & access.' });
  const now = new Date().toISOString(), read = readLines(items, now);
  if (read.error) return res.status(read.status).json({ error: read.error });
  const lines = read.lines.map((l) => ({ menu_item_id: l.menuItem.id, name: l.name, qty: l.qty, unit_price_cents: l.unit_price_cents, note: l.note, station: l.station, piece_id: l.piece_id }));
  const id = Number(db.prepare('INSERT INTO house_orders (client_id, requested_at, requested_by, table_name, guests, items) VALUES (?, ?, ?, ?, ?, ?)')
    .run(clientId, now, req.staff?.name ?? null, at.name, guests, JSON.stringify(lines)).lastInsertRowid);
  const h = load(id);
  changed(h);
  res.status(201).json(view(h));
});
app.post('/api/house-orders/:id/cancel', requireRole('pos'), (req, res) => {
  const h = load(req.params.id);
  if (!h) return res.status(404).json({ error: 'Not found' });
  if (h.status !== 'pending') return res.status(409).json({ error: `This was already ${h.status}` });
  db.prepare("UPDATE house_orders SET status = 'cancelled', closed_at = ? WHERE id = ?").run(new Date().toISOString(), h.id);
  changed(load(h.id));
  res.json({ ok: true });
});
// The tablet with the cashier printer (a till, or a waiter tablet) printed it.
app.post('/api/house-orders/:id/printed', requireRole('pos', 'barista'), (req, res) => {
  const h = load(req.params.id);
  if (h?.status !== 'approved') return res.status(409).json({ error: 'Only an approved order prints' });
  db.prepare('UPDATE house_orders SET printed_at = ? WHERE id = ?').run(new Date().toISOString(), h.id);
  changed(h);
  res.json({ ok: true });
});

// ----- The approvers (and the Developer, who sees the list but doesn't approve) -----
app.get('/api/admin/house', (req, res) => {
  dropOld();
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  res.json({ me: req.staff?.id ?? null, approvers: approvers().map((a) => ({ id: a.id, name: a.name })),
    orders: db.prepare("SELECT * FROM house_orders WHERE status = 'pending' OR requested_at >= ? ORDER BY id DESC LIMIT 200").all(since).map(view) });
});
app.post('/api/admin/house/:id', (req, res) => {
  const me = approvers().find((a) => a.id === req.staff?.id), decision = req.body?.decision;
  if (!me) return res.status(403).json({ error: 'Only the admins set as approvers can answer this' });
  if (!['approve', 'decline'].includes(decision)) return res.status(400).json({ error: 'Approve or decline' });
  dropOld();
  const h = load(req.params.id);
  if (!h) return res.status(404).json({ error: 'Not found' });
  if (h.status !== 'pending') return res.status(409).json({ error: `This was already ${h.status}` });
  const now = new Date().toISOString();
  const status = decision === 'approve' ? 'approved' : 'declined';
  let announce = () => {};
  db.exec('SAVEPOINT house_answer');
  try {
    db.prepare('INSERT INTO house_answers (house_id, staff_id, name, decision, at) VALUES (?, ?, ?, ?, ?)').run(h.id, me.id, me.name, decision, now);
    if (status === 'approved') announce = takeFromStock(h);
    db.prepare('UPDATE house_orders SET status = ?, closed_at = ? WHERE id = ?').run(status, now, h.id);
    db.exec('RELEASE house_answer');
  } catch (err) {
    db.exec('ROLLBACK TO house_answer; RELEASE house_answer');
    throw err;
  }
  announce();
  const after = load(h.id);
  changed(after);
  res.json(view(after));
  if (status === 'approved') void print(h.id, currentStore()).catch(() => {});
});
