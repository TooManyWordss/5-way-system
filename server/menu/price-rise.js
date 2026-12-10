import { db } from '../core/db.js';
import { app, storeBroadcast } from '../core/http.js';
import { STORES, storeContext } from '../core/config.js';
import { isDate, localDate } from '../core/dates.js';
import { getSetting, setSetting } from '../core/settings.js';
import { logActivity } from '../sales/orders.js';

// ---------- Menu prices rise 10% every 6 months ----------
// On the due date (first June 10, 2027, then every 6 months) every item on the menu goes up 10%, rounded up to the
// whole peso. Everyone with admin access gets a pop-up; for 48 hours the Developer or an owner can put the old prices
// back (items whose price was changed again since are left as they are).
export const RISE_PERCENT = 10;
export const FIRST_RISE = '2027-06-10';
export const REVERT_HOURS = 48;
const nextDue = () => getSetting('price_rise_next', FIRST_RISE);
export const addMonths = (date, months) => {
  const [y, m, d] = date.split('-').map(Number), total = y * 12 + (m - 1) + months, year = Math.floor(total / 12), month = total % 12 + 1;
  const day = Math.min(d, new Date(Date.UTC(year, month, 0)).getUTCDate());
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};
export const raised = (cents) => Math.ceil((cents * (100 + RISE_PERCENT)) / 100 / 100) * 100;
const SYSTEM = { role: 'admin', staff: { id: null, name: 'Automatic price rise' } };

// Runs the rise if it's due in the current store. Returns the rise id, or null.
export function riseIfDue(today = localDate()) {
  const due = nextDue();
  if (today < due) return null;
  let next = addMonths(due, 6);
  while (next <= today) next = addMonths(next, 6); // the server was off for a long time: one rise, then back on schedule
  const items = db.prepare("SELECT id, name, category, price_cents FROM menu_items WHERE active = 1 AND status = 'approved' AND price_cents > 0").all();
  db.exec('BEGIN IMMEDIATE');
  let id;
  try {
    id = Number(db.prepare('INSERT INTO price_rises (at, percent, due_date) VALUES (?, ?, ?)').run(new Date().toISOString(), RISE_PERCENT, due).lastInsertRowid);
    const save = db.prepare('INSERT INTO price_rise_items (rise_id, menu_item_id, name, category, old_cents, new_cents) VALUES (?, ?, ?, ?, ?, ?)');
    const update = db.prepare('UPDATE menu_items SET price_cents = ?, version = version + 1 WHERE id = ?');
    for (const i of items) { const to = raised(i.price_cents); update.run(to, i.id); save.run(id, i.id, i.name, i.category, i.price_cents, to); }
    setSetting('price_rise_next', next);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  logActivity(SYSTEM, 'menu.price-rise', `Every menu price went up ${RISE_PERCENT}% (${items.length} items). Next rise: ${next}.`);
  storeBroadcast('admin').emit('menu.priceRise', { id });
  storeBroadcast(['pos', 'barista', 'admin']).emit('menu.updated');
  storeBroadcast(['pos', 'kitchen', 'barista', 'admin']).emit('dining.updated');
  return id;
}
const checkAll = () => { for (const store of Object.keys(STORES)) storeContext.run(store, () => { try { riseIfDue(); } catch (e) { console.error('Price rise failed', e); } }); };
setTimeout(checkAll, 5_000).unref();
setInterval(checkAll, 15 * 60_000).unref();

const readerOf = (req) => (req.staff ? `s:${req.staff.id}` : 'dev');
const mayRevert = (req) => !req.staff || req.staff.admin_role === 'owner';
const revertUntil = (r) => new Date(new Date(r.at).getTime() + REVERT_HOURS * 3_600_000).toISOString();
const shape = (r, req) => {
  const items = db.prepare('SELECT * FROM price_rise_items WHERE rise_id = ? ORDER BY category, name').all(r.id);
  const until = revertUntil(r);
  return { ...r, items, revert_until: until, can_revert: !r.reverted_at && until > new Date().toISOString() && mayRevert(req),
    seen: !!db.prepare('SELECT 1 FROM price_rise_seen WHERE rise_id = ? AND reader = ?').get(r.id, readerOf(req)) };
};

// Everyone with admin access: the next rise, past rises, and the ones this login hasn't seen.
app.get('/api/admin/price-rise', (req, res) => {
  const rises = db.prepare('SELECT * FROM price_rises ORDER BY id DESC LIMIT 12').all().map((r) => shape(r, req));
  res.json({ next: nextDue(), percent: RISE_PERCENT, revertHours: REVERT_HOURS, mayRevert: mayRevert(req), developer: !req.staff, rises });
});
app.post('/api/admin/price-rise/:id/seen', (req, res) => {
  db.prepare('INSERT OR IGNORE INTO price_rise_seen (rise_id, reader) VALUES (?, ?)').run(Number(req.params.id), readerOf(req));
  res.json({ ok: true });
});
// The Developer or an owner, within 48 hours: back to the old prices.
app.post('/api/admin/price-rise/:id/revert', (req, res) => {
  if (!mayRevert(req)) return res.status(403).json({ error: 'Only the developer or an owner can undo a price rise.' });
  const rise = db.prepare('SELECT * FROM price_rises WHERE id = ?').get(Number(req.params.id));
  if (!rise) return res.status(404).json({ error: 'Price rise not found' });
  if (rise.reverted_at) return res.status(409).json({ error: 'Those prices were already put back' });
  if (revertUntil(rise) <= new Date().toISOString()) return res.status(409).json({ error: `A price rise can only be undone within ${REVERT_HOURS} hours` });
  let back = 0, kept = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const i of db.prepare('SELECT * FROM price_rise_items WHERE rise_id = ?').all(rise.id)) {
      const changed = db.prepare('UPDATE menu_items SET price_cents = ?, version = version + 1 WHERE id = ? AND price_cents = ?').run(i.old_cents, i.menu_item_id, i.new_cents).changes;
      if (changed) back += 1; else kept += 1;
    }
    db.prepare('UPDATE price_rises SET reverted_at = ?, reverted_by = ?, kept_count = ? WHERE id = ?').run(new Date().toISOString(), req.staff?.name ?? 'Developer', kept, rise.id);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  logActivity(req, 'menu.price-rise-undone', `Undid the ${rise.percent}% price rise of ${rise.due_date}: ${back} items back to their old price${kept ? `, ${kept} left as they were (changed since)` : ''}`);
  storeBroadcast('admin').emit('menu.priceRise', { id: rise.id });
  storeBroadcast(['pos', 'barista', 'admin']).emit('menu.updated');
  storeBroadcast(['pos', 'kitchen', 'barista', 'admin']).emit('dining.updated');
  res.json({ ok: true, back, kept });
});
// The Developer moves the next rise (e.g. to hold it off, or to run it now with today's date).
app.put('/api/admin/price-rise/next', (req, res) => {
  if (req.staff) return res.status(403).json({ error: 'Only the developer can change when prices rise.' });
  const date = req.body?.date;
  if (!isDate(date)) return res.status(400).json({ error: 'Choose a date' });
  setSetting('price_rise_next', date);
  logActivity(req, 'menu.price-rise-scheduled', `Next ${RISE_PERCENT}% price rise set for ${date}`);
  const id = riseIfDue();
  res.json({ ok: true, next: nextDue(), rose: id });
});
