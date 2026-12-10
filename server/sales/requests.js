import { requireRole, SELLERS } from '../auth/sessions.js';
import { localDate, money } from '../core/dates.js';
import { db } from '../core/db.js';
import { cashierCopyOn, setSetting } from '../core/settings.js';
import { app, askPrinter, notifyOwnerOverview, PRINTERS, printerHolders, storeBroadcast } from '../core/http.js';
import { attachItems, loadOrder, logActivity } from './orders.js';
import { voidOrder } from './routes.js';
import { printWaiterSlips } from '../kitchen/slips.js';
import { announceTables, openTableOrders } from '../tables/routes.js';

// ---------- Waiter requests: the cashier approves ----------
// A waiter's order needs no approval: it goes on the bill and to the stations when it's sent. A waiter moving a
// party to another table waits here for the cashier's approval. Orders saved "held" before that change (status
// 'held') still show here, to approve or reject: rejecting puts their stock back and prints ORDER CANCELLED.
// The cashier moves a party straight away. Every approval is signed with the cashier's code (see codes.js).


const announceRequests = () => storeBroadcast(['pos', 'barista', 'admin']).emit('requests.updated');
const table = (id) => db.prepare('SELECT * FROM floor_tables WHERE id = ? AND active = 1').get(Number(id));

// Moves a party (its orders still on the floor, paid or not, and any bill request) to a free table.
function moveParty(req, from, to) {
  if (from.id === to.id) throw Object.assign(new Error('Choose a different table'), { status: 400 });
  const orders = openTableOrders(from.id);
  if (!orders.length) throw Object.assign(new Error(`${from.name} has no party to move`), { status: 409 });
  if (openTableOrders(to.id).length) throw Object.assign(new Error(`${to.name} is taken. Choose a free table.`), { status: 409 });
  db.exec('SAVEPOINT move_write');
  try {
    const move = db.prepare('UPDATE orders SET table_id = ?, table_name = ? WHERE id = ?');
    for (const o of orders) move.run(to.id, to.name, o.id);
    db.prepare('UPDATE floor_tables SET bill_requested_at = ?, bill_requested_by = ?, bill_pay_by = ? WHERE id = ?').run(from.bill_requested_at ?? null, from.bill_requested_by ?? null, from.bill_pay_by ?? null, to.id);
    db.prepare('UPDATE floor_tables SET bill_requested_at = NULL, bill_requested_by = NULL, bill_pay_by = NULL WHERE id = ?').run(from.id);
    // A joined table's party takes its place in the joined bill with it.
    db.prepare('UPDATE floor_tables SET join_group = (SELECT join_group FROM floor_tables WHERE id = ?) WHERE id = ?').run(from.id, to.id);
    db.prepare('UPDATE floor_tables SET join_group = NULL WHERE id = ?').run(from.id);
    logActivity(req, 'table.moved', `Moved the party at ${from.name} to ${to.name} (${orders.length} order${orders.length === 1 ? '' : 's'})`);
    db.exec('RELEASE move_write');
  } catch (err) {
    db.exec('ROLLBACK TO move_write; RELEASE move_write');
    throw err;
  }
  announceTables();
}

// Whether the cashier printer prints the cashier's copy of each order: the cashier turns it on or off.
app.get('/api/printers/settings', requireRole(...SELLERS, 'kitchen'), (req, res) => res.json({ cashierCopy: cashierCopyOn() }));
app.put('/api/printers/settings', requireRole('pos'), (req, res) => {
  if (typeof req.body?.cashierCopy !== 'boolean') return res.status(400).json({ error: 'cashierCopy must be true or false' });
  setSetting('print_cashier_copy', req.body.cashierCopy ? '1' : '0');
  logActivity(req, 'printers.copy', req.body.cashierCopy ? 'The cashier copy of each order prints again' : 'Stopped printing the cashier copy of each order');
  storeBroadcast(['pos', 'barista', 'kitchen']).emit('printers.updated');
  res.json({ cashierCopy: cashierCopyOn() });
});
// Which tablet holds each of the three printers right now.
app.get('/api/printers', requireRole(...SELLERS, 'kitchen'), (req, res) => res.json(printerHolders()));
// A tablet prints its slips on a printer another tablet holds: true when that tablet printed them.
app.post('/api/printers/print', requireRole(...SELLERS, 'kitchen'), async (req, res) => {
  const { printer, slips } = req.body ?? {};
  if (!PRINTERS.includes(printer) || printer === 'cashier' || !Array.isArray(slips) || !slips.length || slips.length > 4) return res.status(400).json({ error: 'Nothing to print' });
  res.json({ ok: await askPrinter(printer, { slips: slips.slice(0, 4).map((slip) => ({ ...slip, prep: printer })) }) });
});

// What's waiting for the cashier today: waiters' held orders and table moves.
app.get('/api/requests', requireRole(...SELLERS), (req, res) => {
  const orders = attachItems(db.prepare("SELECT * FROM orders WHERE status = 'held' ORDER BY created_at, id").all());
  const moves = db.prepare(
    `SELECT m.*, f.name AS from_name, t.name AS to_name FROM table_moves m
       LEFT JOIN floor_tables f ON f.id = m.from_table_id LEFT JOIN floor_tables t ON t.id = m.to_table_id
      WHERE m.status = 'waiting' ORDER BY m.id`
  ).all();
  res.json({ orders, moves, today: localDate() });
});

// The cashier approves a waiter's order: it goes on the table's bill and to the kitchen and barista, and the
// cashier's printer prints the copy (and any drink slip).
app.post('/api/requests/order/:id/approve', requireRole('pos'), (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order || order.status !== 'held') return res.status(409).json({ error: 'That order was already approved or rejected' });
  // Orders from before slips printed at once were kept from the kitchen too: those go to the stations now.
  const late = order.kitchen_status === 'held';
  const kitchenStatus = !late ? order.kitchen_status : order.items.some((i) => i.sends_to_kitchen && i.qty > 0) ? 'new' : 'none';
  db.prepare("UPDATE orders SET status = 'open', kitchen_status = ? WHERE id = ? AND status = 'held'").run(kitchenStatus, order.id);
  logActivity(req, 'order.approved', `Approved ${order.staff_name ?? 'a waiter'}’s order #${order.receipt_label} for ${order.table_name ?? 'a table'} (${money(order.total_cents)})`, order.id);
  const approved = loadOrder(order.id);
  res.locals.codeOrderId = order.id;
  res.locals.codeDetail = `Approved ${order.staff_name ?? 'waiter'}’s order #${order.receipt_label} · ${order.table_name ?? ''} · ${money(order.total_cents)}`;
  storeBroadcast(['kitchen', 'admin', 'pos', 'barista']).emit('order.updated', approved);
  announceTables(); announceRequests(); notifyOwnerOverview();
  if (late) void printWaiterSlips(approved).catch(() => {});
  res.json(approved);
});

app.post('/api/requests/order/:id/reject', requireRole('pos'), (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order || order.status !== 'held') return res.status(409).json({ error: 'That order was already approved or rejected' });
  const why = typeof req.body?.reason === 'string' && req.body.reason.trim() ? `: ${req.body.reason.trim().slice(0, 120)}` : '';
  const rejected = voidOrder(req, order, `Rejected by the cashier${why}`, { stations: order.kitchen_status !== 'held' });
  res.locals.codeOrderId = order.id;
  res.locals.codeDetail = `Rejected ${order.staff_name ?? 'waiter'}’s order #${order.receipt_label}${why}`;
  announceRequests();
  res.json(rejected);
});

// Move a party to another table: the cashier does it now; a waiter's move waits for the cashier's approval.
app.post('/api/tables/:id/move', requireRole(...SELLERS), (req, res) => {
  const from = table(req.params.id), to = table(req.body?.toTableId);
  if (!from || !to) return res.status(404).json({ error: 'Table not found' });
  if (from.kind === 'takeout' || to.kind === 'takeout') return res.status(400).json({ error: 'A takeout tab doesn’t move to a table' });
  if (!openTableOrders(from.id).length) return res.status(409).json({ error: `${from.name} has no party to move` });
  if (openTableOrders(to.id).length) return res.status(409).json({ error: `${to.name} is taken. Choose a free table.` });
  if (req.role === 'barista') {
    db.prepare('INSERT INTO table_moves (from_table_id, to_table_id, requested_at, requested_by) VALUES (?, ?, ?, ?)')
      .run(from.id, to.id, new Date().toISOString(), req.staff?.name ?? null);
    res.locals.codeDetail = `Asked to move ${from.name} to ${to.name}`;
    announceRequests();
    return res.status(202).json({ requested: true, message: `Asked the cashier to move ${from.name} to ${to.name}` });
  }
  moveParty(req, from, to);
  res.locals.codeDetail = `Moved ${from.name} to ${to.name}`;
  res.json({ moved: true, message: `${from.name} moved to ${to.name}` });
});

app.post('/api/requests/move/:id/:answer(approve|reject)', requireRole('pos'), (req, res) => {
  const move = db.prepare("SELECT * FROM table_moves WHERE id = ? AND status = 'waiting'").get(Number(req.params.id));
  if (!move) return res.status(409).json({ error: 'That move was already approved or rejected' });
  const from = table(move.from_table_id), to = table(move.to_table_id), approve = req.params.answer === 'approve';
  if (approve) {
    if (!from || !to) return res.status(404).json({ error: 'Table not found' });
    moveParty(req, from, to);
  }
  db.prepare('UPDATE table_moves SET status = ?, closed_at = ?, closed_by = ? WHERE id = ?')
    .run(approve ? 'approved' : 'rejected', new Date().toISOString(), req.staff?.name ?? null, move.id);
  res.locals.codeDetail = `${approve ? 'Approved' : 'Rejected'} moving ${from?.name ?? '?'} to ${to?.name ?? '?'} (asked by ${move.requested_by ?? 'a waiter'})`;
  announceRequests();
  res.json({ ok: true });
});
