import { db } from '../core/db.js';
import { app, storeBroadcast } from '../core/http.js';
import { requireRole } from '../auth/sessions.js';

// ---------- Direct chat: a screen writes to one admin, who answers from the admin panel ----------
// One private conversation per admin and per person (or per screen, when it's signed in with the shared PIN).
// Only those two see it. Admin 0 is the Developer. The owner's announcements stay in ./routes.js.
const SCREENS = ['pos', 'barista', 'kitchen', 'inventory'];
const SCREEN_LABEL = { pos: 'Cashier', barista: 'Waiter', kitchen: 'Kitchen', inventory: 'Inventory' };
const DAYS = 30;
const since = () => new Date(Date.now() - DAYS * 86_400_000).toISOString();
const readBody = (value) => typeof value === 'string' ? value.trim().slice(0, 500) : '';
const changed = () => storeBroadcast([...SCREENS, 'admin']).emit('chat.updated'); // says only that something changed: each screen asks for its own
const peerOf = (req) => req.staff?.id ? { key: `s:${req.staff.id}`, name: req.staff.name } : { key: `screen:${req.role}`, name: `${SCREEN_LABEL[req.role]} tablet` };
const admins = () => [...db.prepare("SELECT id, name FROM staff WHERE active = 1 AND admin_role IS NOT NULL AND admin_role != 'inventory' ORDER BY name").all(), { id: 0, name: 'Developer' }];
const thread = (adminId, peer) => db.prepare('SELECT id, from_admin, from_name, body, created_at, seen_at FROM admin_chats WHERE admin_id = ? AND peer = ? AND created_at >= ? ORDER BY id DESC LIMIT 200').all(adminId, peer, since()).reverse()
  .map((m) => ({ id: m.id, admin: !!m.from_admin, from_name: m.from_name, body: m.body, created_at: m.created_at, seen: !!m.seen_at }));
const unread = (adminId, peer, fromAdmin) => db.prepare('SELECT COUNT(*) AS n FROM admin_chats WHERE admin_id = ? AND peer = ? AND from_admin = ? AND seen_at IS NULL AND created_at >= ?').get(adminId, peer, fromAdmin, since()).n;
const markSeen = (adminId, peer, fromAdmin) => { if (db.prepare('UPDATE admin_chats SET seen_at = ? WHERE admin_id = ? AND peer = ? AND from_admin = ? AND seen_at IS NULL').run(new Date().toISOString(), adminId, peer, fromAdmin).changes) changed(); };
const add = (adminId, peer, screen, fromAdmin, name, body) => {
  db.prepare('INSERT INTO admin_chats (admin_id, peer, peer_name, screen, from_admin, from_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(adminId, peer.key, peer.name, screen, fromAdmin, name, body, new Date().toISOString());
  changed();
};

// ----- On the screens -----
const ownScreen = (req, res, next) => req.role === 'admin' ? res.status(403).json({ error: 'Open Chat in the admin panel' }) : next();
app.get('/api/chat', requireRole(...SCREENS), (req, res) => {
  if (req.role === 'admin') return res.json({ admins: [] }); // an admin looking at this screen has their own chat
  const me = peerOf(req);
  res.json({ admins: admins().filter((a) => a.id !== req.staff?.id).map((a) => ({ ...a, unread: unread(a.id, me.key, 1), last: thread(a.id, me.key).at(-1) ?? null })) });
});
const chosen = (req, res, next) => { req.admin = admins().find((a) => String(a.id) === req.params.adminId); return req.admin ? next() : res.status(404).json({ error: 'That admin no longer has an account' }); };
app.get('/api/chat/:adminId', requireRole(...SCREENS), ownScreen, chosen, (req, res) => res.json({ messages: thread(req.admin.id, peerOf(req).key) }));
app.post('/api/chat/:adminId/seen', requireRole(...SCREENS), ownScreen, chosen, (req, res) => { markSeen(req.admin.id, peerOf(req).key, 1); res.json({ ok: true }); });
app.post('/api/chat/:adminId', requireRole(...SCREENS), ownScreen, chosen, (req, res) => {
  const body = readBody(req.body?.body), me = peerOf(req);
  if (!body) return res.status(400).json({ error: 'Write a message first' });
  add(req.admin.id, me, req.role, 0, me.name, body);
  res.status(201).json({ ok: true });
});

// ----- The admins: each sees only their own conversations -----
const mine = (req) => req.staff?.id ?? 0;
app.get('/api/admin/chat', (req, res) => {
  const chats = db.prepare('SELECT MAX(id) AS id, peer FROM admin_chats WHERE admin_id = ? AND created_at >= ? GROUP BY peer ORDER BY id DESC').all(mine(req), since()).map(({ id, peer }) => {
    const last = db.prepare('SELECT * FROM admin_chats WHERE id = ?').get(id);
    return { peer, name: last.peer_name, screen: SCREEN_LABEL[last.screen], last: { body: last.body, admin: !!last.from_admin, created_at: last.created_at }, unread: unread(mine(req), peer, 0) };
  });
  res.json({ chats, unread: chats.reduce((n, c) => n + c.unread, 0) });
});
app.get('/api/admin/chat/thread', (req, res) => res.json({ messages: thread(mine(req), String(req.query.peer ?? '')) }));
app.post('/api/admin/chat/seen', (req, res) => { markSeen(mine(req), String(req.body?.peer ?? ''), 0); res.json({ ok: true }); });
app.post('/api/admin/chat', (req, res) => {
  const body = readBody(req.body?.body), peer = String(req.body?.peer ?? '');
  const last = db.prepare('SELECT peer_name, screen FROM admin_chats WHERE admin_id = ? AND peer = ? ORDER BY id DESC LIMIT 1').get(mine(req), peer);
  if (!last) return res.status(404).json({ error: 'Conversation not found' });
  if (!body) return res.status(400).json({ error: 'Write a message first' });
  add(mine(req), { key: peer, name: last.peer_name }, last.screen, 1, req.staff?.name ?? 'Developer', body);
  res.status(201).json({ ok: true });
});
