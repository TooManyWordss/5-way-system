import { db } from '../core/db.js';
import { app, io } from '../core/http.js';
import { logActivity } from '../sales/orders.js';
import { codeTaken, isCode, setCode } from '../staff/codes.js';
import { rolesOf } from '../staff/roles.js';
import { ACCOUNT_LABEL, ACCOUNT_ROLES, checkAccountPassword, PAGES, pagesOf, POWERS, powersOf, setAccountPassword } from './accounts.js';

// ---------- Developer: admin accounts (see accounts.js) ----------
// Only the Developer reaches these, except that an account with the 'admins' right sees the list and adds accounts
// (see accountAllows).
const list = () => db.prepare(`SELECT id, name, role, roles, admin_role, admin_pages, admin_powers, created_at, (code IS NOT NULL OR code_hash IS NOT NULL) AS has_code
  FROM staff WHERE active = 1 AND admin_role IS NOT NULL ORDER BY name`).all()
  .map((s) => ({ id: s.id, name: s.name, role: s.admin_role, pages: pagesOf(s), powers: powersOf(s), has_code: !!s.has_code, screens: rolesOf(s), created_at: s.created_at }));
const readAccess = (body) => {
  const role = body?.role;
  if (!ACCOUNT_ROLES.includes(role)) return { error: 'Choose a role: Owner, Manager, Viewer or Inventory office' };
  const pages = role === 'manager' ? [...new Set(Array.isArray(body.pages) ? body.pages : [])].filter((p) => p in PAGES) : [];
  if (role === 'manager' && !pages.length) return { error: 'Tick at least one page this manager can open' };
  return { role, pages };
};
// Owners' codes open every screen; nobody else's admin role changes their screens.
const savePowers = (id, value) => { if (Array.isArray(value)) db.prepare('UPDATE staff SET admin_powers = ? WHERE id = ?').run(JSON.stringify(Object.keys(POWERS).filter((p) => value.includes(p))), id); };
const save = (id, { role, pages }) => db.prepare('UPDATE staff SET admin_role = ?, admin_pages = ?, owner = ? WHERE id = ?').run(role, JSON.stringify(pages), role === 'owner' ? 1 : 0, id);
const endSessions = (id) => { for (const socket of io.sockets.sockets.values()) if (socket.data.staffId === id && socket.data.role === 'admin') socket.disconnect(true); };

app.get('/api/admin/accounts', (req, res) => {
  res.json({ accounts: list(), developer: !req.staff, powers: POWERS, roles: ACCOUNT_LABEL, pages: Object.fromEntries(Object.entries(PAGES).map(([id, p]) => [id, p.label])),
    candidates: db.prepare('SELECT id, name FROM staff WHERE active = 1 AND admin_role IS NULL ORDER BY name').all() });
});
app.post('/api/admin/accounts', (req, res) => {
  const access = readAccess(req.body);
  if (access.error) return res.status(400).json({ error: access.error });
  // An account can't hand out more than it has: only the Developer and owners make another owner.
  if (req.staff && access.role === 'owner' && req.staff.admin_role !== 'owner') return res.status(403).json({ error: 'Only an owner or the Developer can add an owner' });
  const bad = checkAccountPassword(req.body?.password);
  if (bad) return res.status(400).json({ error: bad });
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '', code = req.body?.code ? String(req.body.code) : '';
  if (code && !isCode(code)) return res.status(400).json({ error: 'A staff code is 4 to 6 digits' });
  let id;
  if (req.body?.staffId) {
    const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(req.body.staffId));
    if (!s) return res.status(404).json({ error: 'Staff member not found' });
    if (s.admin_role) return res.status(409).json({ error: `${s.name} already has an admin account` });
    if (code && codeTaken(code, s.id)) return res.status(400).json({ error: 'Someone already has that code. Choose another.' });
    id = s.id;
  } else {
    if (!name || name.length > 40) return res.status(400).json({ error: 'Enter their name' });
    if (db.prepare('SELECT 1 FROM staff WHERE lower(name) = lower(?) AND active = 1').get(name)) return res.status(400).json({ error: `${name} is already on the staff list. Choose them from the list instead.` });
    if (code && codeTaken(code)) return res.status(400).json({ error: 'Someone already has that code. Choose another.' });
    id = Number(db.prepare("INSERT INTO staff (name, role, roles, active, created_at) VALUES (?, 'account', 'account', 1, ?)").run(name, new Date().toISOString()).lastInsertRowid);
  }
  save(id, access);
  savePowers(id, req.staff ? [] : req.body.powers ?? []); // extra rights come from the Developer only
  setAccountPassword(id, req.body.password);
  if (code) setCode(id, code);
  const who = db.prepare('SELECT name FROM staff WHERE id = ?').get(id).name;
  logActivity(req, 'account.added', `Gave ${who} an admin account: ${ACCOUNT_LABEL[access.role]}${access.pages.length ? ` (${access.pages.map((p) => PAGES[p].label).join(', ')})` : ''}`);
  res.status(201).json({ id, name: who });
});
app.put('/api/admin/accounts/:id', (req, res) => {
  const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1 AND admin_role IS NOT NULL').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Account not found' });
  const access = readAccess(req.body);
  if (access.error) return res.status(400).json({ error: access.error });
  save(s.id, access);
  savePowers(s.id, req.body.powers);
  logActivity(req, 'account.changed', `${s.name}’s admin account is now ${ACCOUNT_LABEL[access.role]}${access.pages.length ? ` (${access.pages.map((p) => PAGES[p].label).join(', ')})` : ''}`);
  endSessions(s.id);
  res.json({ ok: true });
});
app.put('/api/admin/accounts/:id/password', (req, res) => {
  const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1 AND admin_role IS NOT NULL').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Account not found' });
  const bad = checkAccountPassword(req.body?.password, s.id);
  if (bad) return res.status(400).json({ error: bad });
  setAccountPassword(s.id, req.body.password);
  logActivity(req, 'account.password', `Changed ${s.name}’s admin password`);
  res.json({ ok: true });
});
// Takes the admin account away. Someone who was only an account (no screens of their own) leaves the staff list.
app.delete('/api/admin/accounts/:id', (req, res) => {
  const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1 AND admin_role IS NOT NULL').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Account not found' });
  const accountOnly = !rolesOf(s).length;
  db.prepare("UPDATE staff SET admin_role = NULL, admin_pages = '[]', admin_powers = '[]', owner = 0, owner_password = NULL, active = ? WHERE id = ?").run(accountOnly ? 0 : 1, s.id);
  if (accountOnly) db.prepare('DELETE FROM passkeys WHERE staff_id = ?').run(s.id);
  logActivity(req, 'account.removed', `Removed ${s.name}’s admin account`);
  endSessions(s.id);
  res.json({ ok: true });
});
