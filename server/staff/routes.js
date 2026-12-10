import { hashSecret, matchesSecret, secretFor } from '../auth/secrets.js';
import { db } from '../core/db.js';
import { pinAllowed, setSetting } from '../core/settings.js';
import { logActivity } from '../sales/orders.js';
import { app, io } from '../core/http.js';
import { makeSetupCode, ROLE_LABEL, setupCodes } from '../passkeys/routes.js';
import { receiptLabel } from '../auth/sessions.js';
import { CAPS, limitsOf, readLimits, readRoles, rolesOf, saveLimits, saveRoles } from './roles.js';
import { localDate } from '../core/dates.js';
import { codeTaken, isCode, lastUsers, setCode } from './codes.js';

// ---------- Admin: staff and sign-in settings ----------

app.get('/api/admin/security', (req, res) => {
  const staff = db
    .prepare(
      `SELECT s.id, s.name, s.role, s.roles, s.limits, s.created_at, s.admin_role, s.code, s.starter_code, (s.code IS NOT NULL OR s.code_hash IS NOT NULL) AS has_code, COUNT(p.id) AS passkeys, MAX(p.last_used_at) AS last_used_at
         FROM staff s LEFT JOIN passkeys p ON p.staff_id = s.id
        WHERE s.active = 1 GROUP BY s.id ORDER BY s.role, s.name`
    )
    .all();
  const passkeys = db
    .prepare('SELECT id, staff_id, role, device, created_at, last_used_at FROM passkeys ORDER BY created_at')
    .all();
  // Admin-only accounts (no screens) are listed under Admin accounts, not here. A Viewer doesn't see the codes.
  const hideCodes = req.staff?.admin_role === 'viewer';
  res.json({ staff: staff.filter((m) => !m.admin_role || rolesOf(m).length).map((m) => ({ ...m, roles: rolesOf(m), limits: limitsOf(m), ...(hideCodes ? { code: null, starter_code: null } : {}) })), caps: CAPS, passkeys, pin: pinSettings(), pinSet: Object.fromEntries(PIN_ROLES.map((role) => [role, !!secretFor(role)])), lastUsers: lastUsers() });
});

// Every staff code use (and wrong code) on one day, newest first, with a summary per person.
app.get('/api/admin/pin-log', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date ?? '')) ? String(req.query.date) : localDate();
  const entries = db.prepare(
    `SELECT l.*, o.station, o.receipt_no FROM pin_log l LEFT JOIN orders o ON o.id = l.order_id
      WHERE l.business_date = ? ORDER BY l.id DESC`
  ).all(date).map((l) => ({ ...l, receipt_label: l.receipt_no ? receiptLabel(l) : null }));
  const people = db.prepare(
    `SELECT staff_id, MAX(staff_name) AS name, MAX(staff_role) AS role,
            SUM(result = 'ok' AND action = 'sign-in') AS sign_ins,
            SUM(result = 'ok' AND action IN ('ring up an order', 'bill out')) AS sales,
            SUM(result = 'ok' AND action IN ('send an order', 'ask for the bill')) AS orders_sent,
            SUM(result = 'ok' AND action = 'change stock') AS stock,
            SUM(result = 'denied') AS denied, MIN(at) AS first_at, MAX(at) AS last_at
       FROM pin_log WHERE business_date = ? AND staff_id IS NOT NULL GROUP BY staff_id ORDER BY name`
  ).all(date);
  const wrong = db.prepare("SELECT COUNT(*) AS n FROM pin_log WHERE business_date = ? AND result = 'wrong'").get(date).n;
  res.json({ date, today: localDate(), entries, people, wrong });
});

app.post('/api/admin/staff', (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 40) return res.status(400).json({ error: 'Name must be 1–40 characters' });
  // One screen or several (a cashier who also waits tables), and anything they may not do.
  const picked = readRoles(req.body?.roles ?? req.body?.role), limited = readLimits(req.body?.limits);
  if (picked.error || limited.error) return res.status(400).json({ error: picked.error ?? limited.error });
  const role = picked.roles[0];
  const code = req.body?.code || null;
  if (code && !isCode(code)) return res.status(400).json({ error: 'A staff code is 4 to 6 digits' });
  if (code && codeTaken(code)) return res.status(400).json({ error: 'Someone already has that code. Choose another.' });
  if (db.prepare('SELECT 1 FROM staff WHERE lower(name) = lower(?) AND active = 1').get(name)) {
    return res.status(400).json({ error: `${name} is already on the staff list` });
  }
  const id = Number(db.prepare('INSERT INTO staff (name, role, created_at) VALUES (?, ?, ?)').run(name, role, new Date().toISOString()).lastInsertRowid);
  if (code) setCode(id, code);
  saveRoles(id, picked.roles); saveLimits(id, limited.limits);
  logActivity(req, 'staff.added', `Added ${name} (${picked.roles.map((r) => ROLE_LABEL[r]).join(' & ')})`);
  res.status(201).json({ id, name, role, roles: picked.roles, limits: limited.limits, code: code ?? null, ...makeSetupCode(id) });
});

// The owner renames someone or moves them to another position. Their code stays unless changed separately;
// a code only ever opens what its owner's current position allows (a kitchen code opens nothing).
app.patch('/api/admin/staff/:id', (req, res) => {
  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!staff) return res.status(404).json({ error: 'Staff member not found' });
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : staff.name;
  if (!name || name.length > 40) return res.status(400).json({ error: 'Name must be 1–40 characters' });
  const picked = readRoles(req.body?.roles ?? req.body?.role ?? rolesOf(staff)), limited = readLimits(req.body?.limits ?? limitsOf(staff));
  if (picked.error || limited.error) return res.status(400).json({ error: picked.error ?? limited.error });
  const role = picked.roles[0], before = rolesOf(staff);
  if (db.prepare('SELECT 1 FROM staff WHERE lower(name) = lower(?) AND active = 1 AND id != ?').get(name, staff.id)) {
    return res.status(400).json({ error: `${name} is already on the staff list` });
  }
  db.prepare('UPDATE staff SET name = ? WHERE id = ?').run(name, staff.id);
  saveRoles(staff.id, picked.roles); saveLimits(staff.id, limited.limits);
  const was = `${staff.name} (${before.map((r) => ROLE_LABEL[r]).join(' & ')})`, now = `${name} (${picked.roles.map((r) => ROLE_LABEL[r]).join(' & ')})`;
  if (was !== now) logActivity(req, 'staff.edited', `${was} → ${now}`);
  if (JSON.stringify(limitsOf(staff)) !== JSON.stringify(limited.limits)) logActivity(req, 'staff.edited', `${name} may not: ${limited.limits.map((c) => CAPS[c]).join(', ') || 'no limits'}`);
  res.json({ id: staff.id, name, role, roles: picked.roles, limits: limited.limits });
});

app.post('/api/admin/staff/:id/code', (req, res) => {
  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!staff) return res.status(404).json({ error: 'Staff member not found' });
  res.json({ name: staff.name, ...makeSetupCode(staff.id) });
});

// The owner sets (or clears, with an empty code) a person's staff code. Codes are unique, and the owner can see them.
app.post('/api/admin/staff/:id/staff-code', (req, res) => {
  const staff = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!staff) return res.status(404).json({ error: 'Staff member not found' });
  const code = req.body?.code || null;
  if (code && !isCode(code)) return res.status(400).json({ error: 'A staff code is 4 to 6 digits' });
  if (code && codeTaken(code, staff.id)) return res.status(400).json({ error: 'Someone already has that code. Choose another.' });
  setCode(staff.id, code);
  logActivity(req, 'staff.code', `${code ? 'Set' : 'Cleared'} ${staff.name}'s staff code`);
  res.json({ ok: true, has_code: !!code, code });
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
