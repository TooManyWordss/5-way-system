import { db } from '../core/db.js';
import { app, io } from '../core/http.js';
import { logActivity } from '../sales/orders.js';
import { codeTaken, isCode, setCode } from '../staff/codes.js';
import { rolesOf } from '../staff/roles.js';
import { checkOwnerPassword, setOwnerPassword } from './owners.js';

// ---------- Owner panel: the owners list (see owners.js) ----------
const list = () => db.prepare(`SELECT id, name, role, roles, created_at, (code IS NOT NULL OR code_hash IS NOT NULL) AS has_code, owner_password IS NOT NULL AS has_password
  FROM staff WHERE active = 1 AND owner = 1 ORDER BY name`).all().map((s) => ({ ...s, has_code: !!s.has_code, has_password: !!s.has_password, screens: rolesOf(s) }));

app.get('/api/admin/owners', (req, res) => {
  const candidates = db.prepare('SELECT id, name FROM staff WHERE active = 1 AND owner = 0 ORDER BY name').all();
  res.json({ me: req.staff ? { id: req.staff.id, name: req.staff.name } : null, main: !req.staff, owners: list(), candidates });
});

// Make someone an owner: a person already on the staff list, or a new one.
app.post('/api/admin/owners', (req, res) => {
  const { staffId, password } = req.body ?? {};
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '', code = req.body?.code ? String(req.body.code) : '';
  const bad = checkOwnerPassword(password);
  if (bad) return res.status(400).json({ error: bad });
  if (code && !isCode(code)) return res.status(400).json({ error: 'A staff code is 4 to 6 digits' });
  let id;
  if (staffId) {
    const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(Number(staffId));
    if (!s) return res.status(404).json({ error: 'Staff member not found' });
    if (s.owner) return res.status(409).json({ error: `${s.name} is already an owner` });
    if (code && codeTaken(code, s.id)) return res.status(400).json({ error: 'Someone already has that code. Choose another.' });
    id = s.id;
  } else {
    if (!name || name.length > 40) return res.status(400).json({ error: 'Enter their name' });
    if (db.prepare('SELECT 1 FROM staff WHERE lower(name) = lower(?) AND active = 1').get(name)) return res.status(400).json({ error: `${name} is already on the staff list. Choose them from the list instead.` });
    if (code && codeTaken(code)) return res.status(400).json({ error: 'Someone already has that code. Choose another.' });
    id = Number(db.prepare("INSERT INTO staff (name, role, roles, active, created_at) VALUES (?, 'owner', 'owner', 1, ?)").run(name, new Date().toISOString()).lastInsertRowid);
  }
  db.prepare('UPDATE staff SET owner = 1 WHERE id = ?').run(id);
  setOwnerPassword(id, password);
  if (code) setCode(id, code);
  const who = db.prepare('SELECT name FROM staff WHERE id = ?').get(id).name;
  logActivity(req, 'owner.added', `Made ${who} an owner`);
  res.status(201).json({ id, name: who });
});

app.put('/api/admin/owners/:id/password', (req, res) => {
  const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1 AND owner = 1').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Owner not found' });
  const bad = checkOwnerPassword(req.body?.password, s.id);
  if (bad) return res.status(400).json({ error: bad });
  setOwnerPassword(s.id, req.body.password);
  logActivity(req, 'owner.password', `Changed ${s.name}’s owner password`);
  res.json({ ok: true });
});

// No longer an owner. Someone who was only an owner (no screens of their own) is taken off the staff list.
app.delete('/api/admin/owners/:id', (req, res) => {
  const s = db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1 AND owner = 1').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Owner not found' });
  if (req.staff?.id === s.id) return res.status(400).json({ error: 'You can’t remove yourself. Ask the main owner or another owner.' });
  const ownerOnly = !rolesOf(s).length;
  db.prepare('UPDATE staff SET owner = 0, owner_password = NULL, active = ? WHERE id = ?').run(ownerOnly ? 0 : 1, s.id);
  if (ownerOnly) db.prepare('DELETE FROM passkeys WHERE staff_id = ?').run(s.id);
  logActivity(req, 'owner.removed', `${s.name} is no longer an owner`);
  for (const socket of io.sockets.sockets.values()) if (socket.data.staffId === s.id && socket.data.role === 'admin') socket.disconnect(true);
  res.json({ ok: true });
});
