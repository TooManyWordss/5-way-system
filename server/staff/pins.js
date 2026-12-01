import crypto from 'node:crypto';
import { localDate } from '../core/dates.js';
import { db } from '../core/db.js';
import { getSetting } from '../core/settings.js';
import { io } from '../core/http.js';
import { currentStore } from '../core/config.js';

// ---------- PIN history ----------
// Every use of a staff code (see codes.js), and every wrong one, goes in pin_log for the owner's PIN history:
// signing in with a code, ringing up or sending an order, billing out, changing stock. A code only works for
// its owner's role; one typed on another role's screen is logged as "denied".

export const ROLE_NAME = { admin: 'Owner', pos: 'Cashier', barista: 'Waiter', kitchen: 'Kitchen', inventory: 'Inventory' };
export const screenName = (role) => (role === 'admin' ? 'admin panel' : `${ROLE_NAME[role].toLowerCase()} screen`);

// Runs once per store database at startup (server/core/init.js).
export function initPinSchema() {
  const columns = new Set(db.prepare('PRAGMA table_info(staff)').all().map((c) => c.name));
  if (!columns.has('code')) db.exec('ALTER TABLE staff ADD COLUMN code TEXT'); // readable, so the owner can see it
  // 1 while a person still has the roster's starter code, which is written in the public repository: it signs actions
  // on an open screen but can't sign in until the owner gives them their own code.
  if (!columns.has('starter_code')) db.exec('ALTER TABLE staff ADD COLUMN starter_code INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    CREATE TABLE IF NOT EXISTS pin_log (
      id            INTEGER PRIMARY KEY,
      at            TEXT    NOT NULL,
      business_date TEXT    NOT NULL,
      staff_id      INTEGER,                   -- NULL when the code matched nobody
      staff_name    TEXT,
      staff_role    TEXT,                      -- the code owner's role
      screen        TEXT    NOT NULL,          -- where it was typed: pos | barista | kitchen | inventory | admin
      action        TEXT    NOT NULL,          -- sign-in | ring up an order | send an order | bill out | …
      result        TEXT    NOT NULL,          -- ok | wrong | denied (a real code, but for another role)
      order_id      INTEGER,
      detail        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pin_log_date ON pin_log(business_date);
  `);
  convertEarlierPins(columns);
}

// The first version kept 4-digit PINs only as an HMAC (staff.pin_hash). With 10 000 possible PINs each one can be
// found again, so people keep the PIN they were given; it becomes their staff code.
function convertEarlierPins(columns) {
  const key = getSetting('staff_pin_key', null);
  if (!columns.has('pin_hash') || !key) return;
  const waiting = db.prepare('SELECT id, pin_hash FROM staff WHERE active = 1 AND pin_hash IS NOT NULL AND code IS NULL AND code_hash IS NULL').all();
  if (!waiting.length) return;
  const byHash = new Map();
  for (let n = 0; n < 10_000; n++) {
    const pin = String(n).padStart(4, '0');
    byHash.set(crypto.createHmac('sha256', key).update(pin).digest('hex'), pin);
  }
  const taken = new Set(db.prepare('SELECT code FROM staff WHERE code IS NOT NULL').all().map((r) => r.code));
  for (const s of waiting) {
    const pin = byHash.get(s.pin_hash);
    if (!pin || taken.has(pin)) continue;
    db.prepare('UPDATE staff SET code = ? WHERE id = ?').run(pin, s.id);
    taken.add(pin);
  }
}

// One line of the PIN history. `screen` is the role of the screen it was typed on.
export function logPin(screen, staff, action, result, orderId = null, detail = null) {
  const now = new Date();
  db.prepare(
    `INSERT INTO pin_log (at, business_date, staff_id, staff_name, staff_role, screen, action, result, order_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(now.toISOString(), localDate(now), staff?.id ?? null, staff?.name ?? null, staff?.role ?? null, screen ?? 'admin', action, result, orderId, detail);
  io.to(`${currentStore()}:admin`).emit('pin.used');
}
