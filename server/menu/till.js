import { db } from '../core/db.js';
import { app, storeBroadcast } from '../core/http.js';
import { money } from '../core/dates.js';
import { requireRole } from '../auth/sessions.js';
import { logActivity } from '../sales/orders.js';
import { menuItemProblem } from './routes.js';
import { descriptionProblem } from './details.js';

// ---------- The cashier edits the menu ----------
// From the till, the cashier can add a menu item and change an existing item's price, each confirmed on screen
// and signed with their staff code (staff/codes.js). Once the till sets an item's price (a new item or a change),
// the till can't change that price again for 48 hours. Every change alerts everyone with admin access.
export const COOLDOWN_HOURS = 48;
const COOLDOWN_MS = COOLDOWN_HOURS * 3_600_000;
// When the till may next change this item's price, or null if it may now.
export function lockedUntil(menuItemId, now = Date.now()) {
  const last = db.prepare('SELECT MAX(at) AS at FROM till_menu_changes WHERE menu_item_id = ?').get(menuItemId)?.at;
  const until = last ? new Date(last).getTime() + COOLDOWN_MS : 0;
  return until > now ? new Date(until).toISOString() : null;
}
const hoursLeft = (iso) => Math.ceil((new Date(iso).getTime() - Date.now()) / 3_600_000);

function record(req, item, kind, oldCents) {
  const id = Number(db.prepare(`INSERT INTO till_menu_changes (menu_item_id, kind, item_name, category, old_cents, new_cents, at, staff_id, staff_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(item.id, kind, item.name, item.category, oldCents, item.price_cents, new Date().toISOString(), req.staff?.id ?? null, req.staff?.name ?? null).lastInsertRowid);
  const change = db.prepare('SELECT * FROM till_menu_changes WHERE id = ?').get(id);
  storeBroadcast('admin').emit('menu.tillChanged', change);
  storeBroadcast(['pos', 'barista', 'admin']).emit('menu.updated');
  storeBroadcast(['pos', 'kitchen', 'barista', 'admin']).emit('dining.updated');
  return change;
}

// The till's menu list: every item on the menu with its price and when the till may change it again.
app.get('/api/pos/menu', requireRole('pos'), (req, res) => {
  const items = db.prepare("SELECT id, name, category, price_cents, per_grams FROM menu_items WHERE active = 1 AND status = 'approved' ORDER BY category, name").all();
  res.json({ cooldownHours: COOLDOWN_HOURS, items: items.map((i) => ({ ...i, locked_until: lockedUntil(i.id) })) });
});

app.post('/api/pos/menu/items', requireRole('pos'), (req, res) => {
  const { name, category, priceCents, sendsToKitchen, description } = req.body ?? {};
  const problem = menuItemProblem({ name, category, priceCents }) ?? descriptionProblem(description);
  if (problem) return res.status(400).json({ error: problem });
  const now = new Date().toISOString();
  const id = Number(db.prepare(`INSERT INTO menu_items (name, category, price_cents, sends_to_kitchen, status, requested_by, requested_at, reviewed_at, description)
    VALUES (?, ?, ?, ?, 'approved', ?, ?, ?, ?)`).run(name.trim(), category.trim(), priceCents, sendsToKitchen === false ? 0 : 1, req.role, now, now, typeof description === 'string' && description.trim() ? description.trim() : null).lastInsertRowid);
  const item = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id);
  logActivity(req, 'menu.added', `Added ${item.name} (${item.category}) at ${money(item.price_cents)} from the till`);
  res.locals.codeDetail = `Added ${item.name} · ${money(item.price_cents)}`;
  record(req, item, 'added', null);
  res.status(201).json({ ...item, locked_until: lockedUntil(item.id) });
});

app.post('/api/pos/menu/:id/price', requireRole('pos'), (req, res) => {
  const item = db.prepare("SELECT * FROM menu_items WHERE id = ? AND active = 1 AND status = 'approved'").get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'That item is no longer on the menu' });
  const priceCents = req.body?.priceCents;
  if (!Number.isInteger(priceCents) || priceCents <= 0 || priceCents > 1_000_000) return res.status(400).json({ error: 'Enter a valid price' });
  if (priceCents === item.price_cents) return res.status(400).json({ error: `${item.name} is already ${money(priceCents)}` });
  const until = lockedUntil(item.id);
  if (until) return res.status(409).json({ error: `${item.name}’s price was changed from the till less than ${COOLDOWN_HOURS} hours ago. It can be changed again in ${hoursLeft(until)} hour${hoursLeft(until) === 1 ? '' : 's'}.`, locked_until: until });
  db.prepare('UPDATE menu_items SET price_cents = ?, version = version + 1 WHERE id = ?').run(priceCents, item.id);
  const updated = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(item.id);
  logActivity(req, 'menu.edited', `Changed ${item.name}’s price from ${money(item.price_cents)} to ${money(priceCents)} from the till`);
  res.locals.codeDetail = `${item.name} ${money(item.price_cents)} → ${money(priceCents)}`;
  record(req, updated, 'price', item.price_cents);
  res.json({ ...updated, locked_until: lockedUntil(item.id) });
});

// Everyone with admin access: the till's menu changes, newest first, and which ones this login hasn't seen.
const readerOf = (req) => (req.staff ? `s:${req.staff.id}` : 'dev');
app.get('/api/admin/menu-changes', (req, res) => {
  const reader = readerOf(req);
  const changes = db.prepare(`SELECT c.*, EXISTS (SELECT 1 FROM till_menu_seen s WHERE s.change_id = c.id AND s.reader = ?) AS seen
    FROM till_menu_changes c ORDER BY c.id DESC LIMIT 100`).all(reader).map((c) => ({ ...c, seen: !!c.seen }));
  res.json({ changes, unseen: changes.filter((c) => !c.seen).length });
});
app.post('/api/admin/menu-changes/seen', (req, res) => {
  const reader = readerOf(req), mark = db.prepare('INSERT OR IGNORE INTO till_menu_seen (change_id, reader) VALUES (?, ?)');
  for (const { id } of db.prepare('SELECT id FROM till_menu_changes').all()) mark.run(id, reader);
  res.json({ ok: true });
});
