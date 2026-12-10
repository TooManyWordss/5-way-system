import { db } from '../core/db.js';
import { app, storeBroadcast } from '../core/http.js';
import { getSetting, setSetting } from '../core/settings.js';
import { requireRole } from '../auth/sessions.js';
import { logActivity } from '../sales/orders.js';
import { screenName } from '../staff/pins.js';
export { initMessageSchema } from './schema.js';

// ---------- Messages: the owner writes to every screen, one screen, or one person; they reply ----------
// A screen sees the owner's messages meant for it and the owner's replies in those threads, plus its own replies.
// Other people's replies go to the owners only.
const SCREENS = ['pos', 'barista', 'kitchen', 'inventory'];
const SCREEN_LABEL = { pos: 'Cashier', barista: 'Waiter', kitchen: 'Kitchen', inventory: 'Inventory' };
const DAYS = 30;
const since = () => new Date(Date.now() - DAYS * 86400000).toISOString();
const readBody = (value) => typeof value === 'string' ? value.trim().slice(0, 500) : '';
const changed = () => storeBroadcast([...SCREENS, 'admin']).emit('messages.updated');
// Who is reading: the person, or the screen when it's signed in with the shared PIN.
const readerOf = (req) => req.staff?.id ? { key: `s:${req.staff.id}`, name: req.staff.name } : { key: `screen:${req.role}`, name: `${SCREEN_LABEL[req.role] ?? req.role} tablet` };
const toLabel = (m) => m.to_kind === 'all' ? 'Everyone' : m.to_kind === 'screen' ? `${SCREEN_LABEL[m.to_screen]} screen` : m.to_name;

// ----- On the screens -----
const forScreen = (req) => {
  const params = [since(), req.role, req.staff?.id ?? -1];
  return db.prepare(`SELECT * FROM messages WHERE thread_id IS NULL AND created_at >= ?
      AND (to_kind = 'all' OR (to_kind = 'screen' AND to_screen = ?) OR (to_kind = 'person' AND to_staff_id = ?))
    ORDER BY id DESC LIMIT 50`).all(...params);
};
app.get('/api/messages', requireRole(...SCREENS), (req, res) => {
  if (req.role === 'admin') return res.json({ threads: [], unseen: 0 }); // the owner's all-screens view
  const me = readerOf(req), seen = db.prepare('SELECT 1 FROM message_seen WHERE message_id = ? AND reader = ?');
  const threads = forScreen(req).map((m) => {
    const replies = db.prepare(`SELECT * FROM messages WHERE thread_id = ? AND (from_owner = 1 OR ${req.staff?.id ? 'from_staff_id = ?' : "(from_staff_id IS NULL AND from_role = ?)"}) ORDER BY id`)
      .all(m.id, req.staff?.id ?? req.role)
      .map((r) => ({ id: r.id, from_name: r.from_name, owner: !!r.from_owner, body: r.body, created_at: r.created_at, seen: !r.from_owner || !!seen.get(r.id, me.key) }));
    const unseen = !seen.get(m.id, me.key) || replies.some((r) => !r.seen);
    return { id: m.id, from_name: m.from_name, to: toLabel(m), body: m.body, created_at: m.created_at, unseen, replies };
  });
  res.json({ threads, unseen: threads.filter((t) => t.unseen).length });
});
const visibleThread = (req) => {
  const m = db.prepare('SELECT * FROM messages WHERE id = ? AND thread_id IS NULL').get(Number(req.params.id));
  return m && forScreen(req).some((x) => x.id === m.id) ? m : null;
};
const markSeen = (req, m) => {
  const me = readerOf(req), at = new Date().toISOString();
  const ids = [m.id, ...db.prepare('SELECT id FROM messages WHERE thread_id = ? AND from_owner = 1').all(m.id).map((r) => r.id)];
  const put = db.prepare('INSERT OR IGNORE INTO message_seen (message_id, reader, reader_name, seen_at) VALUES (?, ?, ?, ?)');
  for (const id of ids) put.run(id, me.key, me.name, at);
};
app.post('/api/messages/:id/seen', requireRole(...SCREENS), (req, res) => {
  if (req.role === 'admin') return res.status(403).json({ error: 'Open the Owner panel to read replies' });
  const m = visibleThread(req);
  if (!m) return res.status(404).json({ error: 'Message not found' });
  markSeen(req, m); changed();
  res.json({ ok: true });
});
app.post('/api/messages/:id/reply', requireRole(...SCREENS), (req, res) => {
  if (req.role === 'admin') return res.status(403).json({ error: 'Reply from the Owner panel' });
  const m = visibleThread(req), body = readBody(req.body?.body);
  if (!m) return res.status(404).json({ error: 'Message not found' });
  if (!body) return res.status(400).json({ error: 'Write a reply first' });
  markSeen(req, m);
  db.prepare('INSERT INTO messages (thread_id, from_owner, from_role, from_staff_id, from_name, body, created_at) VALUES (?, 0, ?, ?, ?, ?, ?)')
    .run(m.id, req.role, req.staff?.id ?? null, req.staff?.name ?? `${SCREEN_LABEL[req.role]} tablet`, body, new Date().toISOString());
  changed();
  res.status(201).json({ ok: true });
});

// ----- The owners -----
app.get('/api/admin/messages', (req, res) => {
  const lastLook = getSetting('messages_owner_seen_at', '');
  const threads = db.prepare('SELECT * FROM messages WHERE thread_id IS NULL AND created_at >= ? ORDER BY id DESC LIMIT 100').all(since()).map((m) => ({
    id: m.id, from_name: m.from_name, to: toLabel(m), to_kind: m.to_kind, body: m.body, created_at: m.created_at,
    seen: db.prepare('SELECT reader_name AS name, seen_at FROM message_seen WHERE message_id = ? ORDER BY seen_at').all(m.id),
    replies: db.prepare('SELECT id, from_name, from_role, from_owner, body, created_at FROM messages WHERE thread_id = ? ORDER BY id').all(m.id)
      .map((r) => ({ ...r, owner: !!r.from_owner, screen: r.from_owner ? null : SCREEN_LABEL[r.from_role], new: !r.from_owner && r.created_at > lastLook })),
  }));
  const people = db.prepare('SELECT id, name FROM staff WHERE active = 1 ORDER BY name').all();
  if (req.query.look === '1') setSetting('messages_owner_seen_at', new Date().toISOString());
  res.json({ threads, people, screens: SCREENS.map((s) => ({ id: s, name: SCREEN_LABEL[s] })), newReplies: threads.reduce((n, t) => n + t.replies.filter((r) => r.new).length, 0) });
});
app.post('/api/admin/messages', (req, res) => {
  const body = readBody(req.body?.body), to = String(req.body?.to ?? '');
  if (!body) return res.status(400).json({ error: 'Write a message first' });
  let kind, screen = null, person = null;
  if (to === 'all') kind = 'all';
  else if (SCREENS.includes(to)) { kind = 'screen'; screen = to; }
  else if (/^staff:\d+$/.test(to)) { kind = 'person'; person = db.prepare('SELECT id, name FROM staff WHERE id = ? AND active = 1').get(Number(to.slice(6))); if (!person) return res.status(404).json({ error: 'That person isn’t on the staff list' }); }
  else return res.status(400).json({ error: 'Choose who it’s for' });
  const from = req.staff?.name ?? 'Owner';
  const id = Number(db.prepare('INSERT INTO messages (thread_id, from_owner, from_role, from_staff_id, from_name, to_kind, to_screen, to_staff_id, to_name, body, created_at) VALUES (NULL, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('admin', req.staff?.id ?? null, from, kind, screen, person?.id ?? null, person?.name ?? null, body, new Date().toISOString()).lastInsertRowid);
  logActivity(req, 'message.sent', `${from} sent a message to ${kind === 'all' ? 'everyone' : kind === 'screen' ? `the ${screenName(screen)}` : person.name}`);
  changed();
  res.status(201).json({ id });
});
app.post('/api/admin/messages/:id/reply', (req, res) => {
  const m = db.prepare('SELECT * FROM messages WHERE id = ? AND thread_id IS NULL').get(Number(req.params.id)), body = readBody(req.body?.body);
  if (!m) return res.status(404).json({ error: 'Message not found' });
  if (!body) return res.status(400).json({ error: 'Write a reply first' });
  db.prepare("INSERT INTO messages (thread_id, from_owner, from_role, from_staff_id, from_name, body, created_at) VALUES (?, 1, 'admin', ?, ?, ?, ?)")
    .run(m.id, req.staff?.id ?? null, req.staff?.name ?? 'Owner', body, new Date().toISOString());
  changed();
  res.status(201).json({ ok: true });
});
app.delete('/api/admin/messages/:id', (req, res) => {
  const m = db.prepare('SELECT * FROM messages WHERE id = ? AND thread_id IS NULL').get(Number(req.params.id));
  if (!m) return res.status(404).json({ error: 'Message not found' });
  const ids = [m.id, ...db.prepare('SELECT id FROM messages WHERE thread_id = ?').all(m.id).map((r) => r.id)];
  for (const id of ids) db.prepare('DELETE FROM message_seen WHERE message_id = ?').run(id);
  db.prepare('DELETE FROM messages WHERE id = ? OR thread_id = ?').run(m.id, m.id);
  changed();
  res.json({ ok: true });
});
