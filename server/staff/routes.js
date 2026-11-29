import { hashSecret, matchesSecret, secretFor } from '../auth/secrets.js';
import { db } from '../core/db.js';
import { pinAllowed, setSetting } from '../core/settings.js';
import { logActivity } from '../sales/orders.js';
import { app, io } from '../core/http.js';
import { makeSetupCode, ROLE_LABEL, setupCodes } from '../passkeys/routes.js';
import { receiptLabel } from '../auth/sessions.js';
import { localDate } from '../core/dates.js';
import { storeBroadcast } from '../core/http.js';
import { checkPin, orderPinsRequired, pinProblem, randomPin, setStaffPin } from './pins.js';
import { requireRole } from '../auth/sessions.js';

// The till checks a PIN as soon as it's typed, before queueing a tab order or payment (those are saved on the
// device first and sent later). Wrong PINs count toward the lock and appear in the PIN history; the use
// itself is recorded when the action reaches the server.
const PIN_CHECKS = { 'tab-order': 'pos', 'tab-pay': 'pos' };
app.post('/api/staff-pin/check', requireRole('pos'), (req, res) => {
  const needed = PIN_CHECKS[req.body?.action];
  if (!needed) return res.status(400).json({ error: 'Unknown action' });
  const staff = checkPin(req, req.body?.pin, needed, req.body.action);
  res.json({ name: staff.name });
});

// ---------- Admin: staff and sign-in settings ----------

app.get('/api/admin/security', (req, res) => {
  const staff = db
    .prepare(
      `SELECT s.id, s.name, s.role, s.created_at, s.pin_hash IS NOT NULL AS has_pin, COUNT(p.id) AS passkeys, MAX(p.last_used_at) AS last_used_at
         FROM staff s LEFT JOIN passkeys p ON p.staff_id = s.id
        WHERE s.active = 1 GROUP BY s.id ORDER BY s.role, s.name`
    )
    .all();
  const passkeys = db
    .prepare('SELECT id, staff_id, role, device, created_at, last_used_at FROM passkeys ORDER BY created_at')
    .all();
  res.json({ staff, passkeys, pin: pinSettings(), pinSet: Object.fromEntries(PIN_ROLES.map((role) => [role, !!secretFor(role)])),
    orderPins: orderPinsRequired() });
});

// Set or change someone's 4-digit PIN. Leave `pin` out to have one made up. It's shown to the owner once.
app.post('/api/admin/staff/:id/pin', (req, res) => {
  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!staff) return res.status(404).json({ error: 'Staff member not found' });
  const pin = req.body?.pin ? String(req.body.pin).trim() : randomPin(staff.id);
  const problem = pinProblem(pin, staff.id);
  if (problem) return res.status(400).json({ error: problem });
  setStaffPin(staff.id, pin);
  logActivity(req, 'staff.pin', `${staff.pin_hash ? 'Changed' : 'Set'} ${staff.name}'s PIN`);
  res.json({ name: staff.name, role: staff.role, pin });
});

// Whether sales, tab orders and bar orders need a staff PIN.
app.post('/api/admin/order-pins', (req, res) => {
  if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'on must be true or false' });
  setSetting('order_pins', req.body.on ? '1' : '0');
  logActivity(req, 'settings.changed', req.body.on ? 'Staff PINs are now needed for sales and orders' : 'Turned off staff PINs for sales and orders');
  storeBroadcast(['pos', 'barista']).emit('menu.updated');
  res.json({ orderPins: orderPinsRequired() });
});

// Every staff PIN use (and wrong PIN) on one day, newest first, with a summary per person.
app.get('/api/admin/pin-log', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date ?? '')) ? String(req.query.date) : localDate();
  const entries = db.prepare(
    `SELECT l.*, o.station, o.receipt_no FROM pin_log l LEFT JOIN orders o ON o.id = l.order_id
      WHERE l.business_date = ? ORDER BY l.id DESC`
  ).all(date).map((l) => ({ ...l, receipt_label: l.receipt_no ? receiptLabel(l) : null }));
  const people = db.prepare(
    `SELECT staff_id, MAX(staff_name) AS name, MAX(staff_role) AS role,
            SUM(result = 'ok' AND action = 'sign-in') AS sign_ins, SUM(result = 'ok' AND action IN ('sale', 'tab-pay')) AS sales,
            SUM(result = 'ok' AND action = 'tab-order') AS tab_orders, SUM(result = 'ok' AND action = 'bar-order') AS bar_orders,
            SUM(result = 'denied') AS denied, MIN(at) AS first_at, MAX(at) AS last_at
       FROM pin_log WHERE business_date = ? AND staff_id IS NOT NULL GROUP BY staff_id ORDER BY name`
  ).all(date);
  const wrong = db.prepare("SELECT COUNT(*) AS n FROM pin_log WHERE business_date = ? AND result = 'wrong'").get(date).n;
  res.json({ date, today: localDate(), entries, people, wrong });
});

app.post('/api/admin/staff', (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const role = req.body?.role;
  if (!name || name.length > 40) return res.status(400).json({ error: 'Name must be 1–40 characters' });
  if (!['pos', 'barista', 'kitchen', 'inventory'].includes(role)) return res.status(400).json({ error: 'Choose cashier, barista, kitchen or inventory' });
  if (db.prepare('SELECT 1 FROM staff WHERE lower(name) = lower(?) AND active = 1').get(name)) {
    return res.status(400).json({ error: `${name} is already on the staff list` });
  }
  const id = Number(db.prepare('INSERT INTO staff (name, role, created_at) VALUES (?, ?, ?)').run(name, role, new Date().toISOString()).lastInsertRowid);
  const pin = randomPin(id); // everyone starts with a PIN; the owner can change it
  setStaffPin(id, pin);
  logActivity(req, 'staff.added', `Added ${name} (${ROLE_LABEL[role]})`);
  res.status(201).json({ id, name, role, pin, ...makeSetupCode(id) });
});

app.post('/api/admin/staff/:id/code', (req, res) => {
  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!staff) return res.status(404).json({ error: 'Staff member not found' });
  res.json({ name: staff.name, ...makeSetupCode(staff.id) });
});

// Removing someone signs them out everywhere straight away and deletes their passkeys.
app.delete('/api/admin/staff/:id', (req, res) => {
  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!staff) return res.status(404).json({ error: 'Staff member not found' });
  db.prepare('UPDATE staff SET active = 0 WHERE id = ?').run(staff.id);
  db.prepare('DELETE FROM passkeys WHERE staff_id = ?').run(staff.id);
  for (const [code, c] of setupCodes) if (c.store === req.store && c.staffId === staff.id) setupCodes.delete(code);
  logActivity(req, 'staff.removed', `Removed ${staff.name}`);
  for (const socket of io.sockets.sockets.values()) if (socket.data.staffId === staff.id) socket.disconnect(true);
  res.json({ ok: true });
});

app.delete('/api/admin/passkeys/:id', (req, res) => {
  const result = db.prepare('DELETE FROM passkeys WHERE id = ?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Already removed' });
  logActivity(req, 'passkey.removed', 'Removed a fingerprint / Face ID sign-in');
  res.json({ ok: true });
});

// Shared PINs per staff screen: owner changes override the initial .env value.
export const PIN_ROLES = ['pos', 'barista', 'kitchen', 'inventory'];
export const pinSettings = () => Object.fromEntries(PIN_ROLES.map((role) => [role, pinAllowed(role)]));

app.post('/api/admin/pins/:role', (req, res) => {
  const role = req.params.role;
  const pin = req.body?.pin;
  if (!PIN_ROLES.includes(role)) return res.status(400).json({ error: 'Choose a staff screen' });
  if (typeof pin !== 'string' || !/^\d{4,12}$/.test(pin)) {
    return res.status(400).json({ error: 'PIN must be 4 to 12 digits' });
  }
  setSetting(`pin_${role}_hash`, hashSecret(pin));
  logActivity(req, 'settings.changed', `Changed the shared ${ROLE_LABEL[role].toLowerCase()} PIN`);
  res.json({ ok: true });
});

// Owner: change the owner's password for this store. The current one is needed, so an unattended
// signed-in phone can't be used to lock the owner out.
app.post('/api/admin/password', (req, res) => {
  const { current, password } = req.body ?? {};
  if (!matchesSecret('admin', current)) return res.status(403).json({ error: 'Current password is wrong' });
  if (typeof password !== 'string' || password.length < 10 || password.length > 200) {
    return res.status(400).json({ error: 'New password must be at least 10 characters' });
  }
  setSetting('pin_admin_hash', hashSecret(password));
  logActivity(req, 'settings.changed', 'Changed the owner password');
  res.json({ ok: true });
});

// Turn a shared staff-screen PIN on or off.
app.post('/api/admin/sign-in-settings', (req, res) => {
  for (const role of PIN_ROLES) {
    if (typeof req.body?.[role] !== 'boolean') continue;
    setSetting(`pin_${role}`, req.body[role] ? '1' : '0');
    logActivity(req, 'settings.changed', `${req.body[role] ? 'Allowed' : 'Turned off'} the shared ${ROLE_LABEL[role].toLowerCase()} PIN`);
  }
  res.json(pinSettings());
});
