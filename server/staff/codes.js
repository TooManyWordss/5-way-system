import crypto from 'node:crypto';
import { readSession, requireRole, safeEqual, SELLERS } from '../auth/sessions.js';
import { STOCK_KEEPERS } from '../core/config.js';
import { db } from '../core/db.js';
import { app } from '../core/http.js';
import { getSetting, setSetting } from '../core/settings.js';
import { hashSecret } from '../auth/secrets.js';
import { logPin, ROLE_NAME } from './pins.js';

// Personal staff codes. The owner gives each cashier, waiter and inventory inspector a code of 4–6 digits; it's
// unique, so the code alone says who it is. Once at least one person on a screen has a code, that screen's key
// actions need one, and the person is recorded on what they did:
//   cashier (pos): every bill out (paying, freeing a table, settling on Unpaid tabs)
//   waiter (barista): every order sent and every bill request
//   inspector (inventory): every stock change
//   cashier editing stock from the till: always, even before anyone else has a code
export const CODED_ROLES = ['pos', 'barista', 'inventory'];
export const ALL_ROLES = ['pos', 'barista', 'kitchen', 'inventory'];
export const isCode = (code) => typeof code === 'string' && /^\d{4,6}$/.test(code);
// Codes are kept readable (`code`) so the owner can see each person's code in Staff & access. Codes set before
// that only have a scrypt hash (`code_hash`); the first time one is used, it's filled in.
const matches = (code, hash) => {
  const [scheme, salt, expected] = String(hash).split(':');
  return scheme === 'scrypt' && !!salt && !!expected && safeEqual(crypto.scryptSync(code, salt, 64).toString('hex'), expected);
};
const inRoles = (roles) => `role IN (${roles.map(() => '?').join(',')})`;
// The staff member (on one of `roles`) whose code this is, or null.
export function staffByCode(code, roles = CODED_ROLES) {
  if (!isCode(code)) return null;
  const known = db.prepare(`SELECT id, name, role FROM staff WHERE active = 1 AND code = ? AND ${inRoles(roles)}`).get(code, ...roles);
  if (known) return known;
  const legacy = db.prepare(`SELECT id, name, role, code_hash FROM staff WHERE active = 1 AND code IS NULL AND code_hash IS NOT NULL AND ${inRoles(roles)}`).all(...roles)
    .find((s) => matches(code, s.code_hash));
  if (!legacy) return null;
  db.prepare('UPDATE staff SET code = ? WHERE id = ?').run(code, legacy.id);
  return { id: legacy.id, name: legacy.name, role: legacy.role };
}
// Is the code already someone's? (The owner can't give two people the same code.)
export const codeTaken = (code, exceptId = 0) => !!db.prepare('SELECT 1 FROM staff WHERE active = 1 AND code = ? AND id != ?').get(code, exceptId) ||
  db.prepare('SELECT code_hash FROM staff WHERE active = 1 AND code IS NULL AND code_hash IS NOT NULL AND id != ?').all(exceptId).some((s) => matches(code, s.code_hash));
export const codeRequired = (role) => !!db.prepare('SELECT 1 FROM staff WHERE active = 1 AND (code IS NOT NULL OR code_hash IS NOT NULL) AND role = ?').get(role);
// Sets (or clears, with null) a person's code, readable for the owner and hashed for older builds.
export function setCode(staffId, code) {
  db.prepare('UPDATE staff SET code = ?, code_hash = ?, starter_code = 0 WHERE id = ?').run(code, code ? hashSecret(code) : null, staffId);
}
// Who last used each screen with their code, for the owner.
export const lastUsers = () => Object.fromEntries(CODED_ROLES.map((role) => { try { return [role, JSON.parse(getSetting(`last_user_${role}`, 'null'))]; } catch { return [role, null]; } }));
export function rememberUser(role, staff, action) { setSetting(`last_user_${role}`, JSON.stringify({ name: staff.name, action, at: new Date().toISOString() })); }

const RULES = [
  { method: 'POST', path: /^\/api\/tables\/\d+\/(pay|bill-out)$/, role: 'pos', action: 'bill out' },
  { method: 'POST', path: /^\/api\/orders$/, role: 'pos', action: 'ring up an order' },
  { method: 'POST', path: /^\/api\/orders$/, role: 'barista', action: 'send an order' },
  { method: 'POST', path: /^\/api\/tables\/\d+\/request-bill$/, role: 'barista', action: 'ask for the bill' },
  { method: 'POST', path: /^\/api\/inventory\/\d+\/stock$/, role: 'inventory', action: 'change stock' },
  { method: 'PATCH', path: /^\/api\/inventory\/\d+$/, role: 'inventory', action: 'change stock' },
  { method: 'POST', path: /^\/api\/inventory\/\d+\/stock$/, role: 'pos', action: 'change stock', always: true },
  { method: 'POST', path: /^\/api\/inventory\/(\d+|pieces\/\d+\/remove)\/?(pieces)?$/, role: 'inventory', action: 'change stock' },
  { method: 'POST', path: /^\/api\/inventory\/(\d+|pieces\/\d+\/remove)\/?(pieces)?$/, role: 'pos', action: 'change stock', always: true },
  { method: 'PATCH', path: /^\/api\/inventory\/\d+$/, role: 'pos', action: 'change stock', always: true },
];
// Wrong codes are slowed down like PINs: 8 in a row from one address locks codes for 5 minutes.
// Every check goes in the PIN history: ok, wrong, or a real code from someone in another role ("denied").
const failures = new Map();
export function checkCode(req, code, roles, action = 'check') {
  const key = `${req.store}|${req.ip}`, failure = failures.get(key);
  if (failure?.lockedUntil > Date.now()) return { error: 'Too many wrong codes. Try again in a few minutes.' };
  const staff = staffByCode(code, roles);
  if (!staff) {
    if (!code) return { error: null };
    const count = (failure?.count ?? 0) + 1;
    failures.set(key, count >= 8 ? { count: 0, lockedUntil: Date.now() + 5 * 60_000 } : { count });
    const other = staffByCode(code, ALL_ROLES);
    // Written just after the request: a refused sale rolls back its own writes, and the history keeps the attempt.
    const screen = req.role;
    setImmediate(() => logPin(screen, other, action, other ? 'denied' : 'wrong'));
    return { error: other ? `That code is ${other.name}'s (${ROLE_NAME[other.role]}). Only a ${roles.map((r) => ROLE_NAME[r].toLowerCase()).join(' or ')}'s own code works here.` : 'That staff code isn’t right' };
  }
  failures.delete(key);
  return { staff };
}
// Runs before the routes: the screen's own login must also type a staff code for these actions. The owner doesn't.
app.use((req, res, next) => {
  const session = readSession(req.headers.cookie);
  const rule = RULES.find((r) => r.method === req.method && r.path.test(req.path) && r.role === session?.role);
  if (!rule || (!rule.always && !codeRequired(rule.role))) return next();
  req.role ??= session.role; // the screen it was typed on, for the PIN history (the route's login check runs later)
  const { staff, error } = checkCode(req, req.body?.staffCode, [rule.role], rule.action);
  if (!staff) return res.status(403).json({ error: error ?? (codeRequired(rule.role) ? `Enter your staff code to ${rule.action}` : 'You need a staff code for this. Ask the owner to give you one.'), needsCode: true });
  req.codeStaff = req.staff = staff;
  // The route can add what was done (res.locals.codeDetail, res.locals.codeOrderId) to the history line.
  res.on('finish', () => { if (res.statusCode < 400) { rememberUser(rule.role, staff, rule.action); logPin(req.role, staff, rule.action, 'ok', res.locals.codeOrderId ?? null, res.locals.codeDetail ?? null); } });
  next();
});

// Each screen asks whether it needs codes, and can check one before saving something offline.
app.get('/api/staff-codes', requireRole(...SELLERS, ...STOCK_KEEPERS), (req, res) => res.json({ required: codeRequired(req.role) }));
app.post('/api/staff-codes/check', requireRole(...SELLERS, ...STOCK_KEEPERS), (req, res) => {
  const { staff, error } = checkCode(req, req.body?.staffCode, [req.role], 'check');
  return staff ? res.json({ name: staff.name }) : res.status(403).json({ error: codeRequired(req.role) ? error ?? 'Enter your staff code' : 'No one here has a staff code yet. Ask the owner to give you one.', needsCode: true });
});
