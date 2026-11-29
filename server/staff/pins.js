import crypto from 'node:crypto';
import { localDate } from '../core/dates.js';
import { db } from '../core/db.js';
import { getSetting, setSetting } from '../core/settings.js';
import { io } from '../core/http.js';
import { currentStore } from '../core/config.js';
import { environmentSecretFor } from '../auth/secrets.js';
import { loginFailures } from '../auth/sessions.js';

// ---------- Staff PINs ----------
// Each staff member has a personal 4-digit PIN that only works for their own role: a kitchen PIN can't open
// the POS, a barista PIN can't confirm a sale. The cashier's PIN confirms each sale and tab order, the
// barista's PIN sends an order to the cashier (bar_orders). Every use of a PIN, and every wrong one, goes in
// pin_log for the owner's PIN history.

export const ROLE_NAME = { admin: 'Owner', pos: 'Cashier', barista: 'Barista', kitchen: 'Kitchen', inventory: 'Inventory' };
export const screenName = (role) => (role === 'admin' ? 'admin panel' : `${ROLE_NAME[role].toLowerCase()} screen`);

// Runs once per store database at startup (server/core/init.js).
export function initPinSchema() {
  const columns = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  if (!columns('staff').has('pin_hash')) db.exec('ALTER TABLE staff ADD COLUMN pin_hash TEXT'); // NULL until the owner sets one
  const orderColumns = columns('orders');
  for (const [name, definition] of Object.entries({
    sent_from: 'TEXT',      // 'barista' when the bar sent it to the cashier
    sent_by_id: 'INTEGER',  // the barista who sent it
    sent_by_name: 'TEXT',
    bar_order_id: 'INTEGER',
  })) if (!orderColumns.has(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${definition}`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS bar_orders (
      id            INTEGER PRIMARY KEY,
      client_id     TEXT    NOT NULL UNIQUE,
      created_at    TEXT    NOT NULL,
      business_date TEXT    NOT NULL,
      staff_id      INTEGER,
      staff_name    TEXT,
      customer      TEXT,                      -- optional name so the cashier knows whose it is
      items         TEXT    NOT NULL,          -- JSON [{ menuItemId, qty }] as the bar sent it
      discount      TEXT,                      -- JSON manual discount, or NULL
      total_cents   INTEGER NOT NULL,          -- at the prices when sent; the cashier's sale is what counts
      status        TEXT    NOT NULL DEFAULT 'waiting', -- waiting | confirmed | cancelled
      order_id      INTEGER,
      closed_at     TEXT,
      closed_by     TEXT,
      cancel_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bar_orders_date ON bar_orders(business_date);

    CREATE TABLE IF NOT EXISTS pin_log (
      id            INTEGER PRIMARY KEY,
      at            TEXT    NOT NULL,
      business_date TEXT    NOT NULL,
      staff_id      INTEGER,                   -- NULL when the PIN matched nobody
      staff_name    TEXT,
      staff_role    TEXT,                      -- the PIN owner's role
      screen        TEXT    NOT NULL,          -- where it was typed: pos | barista | kitchen | inventory | admin
      action        TEXT    NOT NULL,          -- sign-in | sale | tab-order | tab-pay | bar-order | bar-cancel | bar-reject
      result        TEXT    NOT NULL,          -- ok | wrong | denied (a real PIN, but for another role)
      order_id      INTEGER,
      detail        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pin_log_date ON pin_log(business_date);
  `);
  // PINs are stored as an HMAC with a random key kept in the database, so a typed PIN finds its owner
  // but the staff table alone doesn't list the PINs.
  if (!getSetting('staff_pin_key', null)) setSetting('staff_pin_key', crypto.randomBytes(32).toString('hex'));
}

// Whether sales, tab orders and bar orders need a staff PIN. On unless the owner turns it off.
export const orderPinsRequired = () => getSetting('order_pins', '1') === '1';
// The PIN step for a role starts once someone in that role has a PIN, so updating the server never stops
// the tills before the owner has handed PINs out.
export const pinsActive = (role) => orderPinsRequired() &&
  !!db.prepare('SELECT 1 FROM staff WHERE role = ? AND active = 1 AND pin_hash IS NOT NULL').get(role);
export const isPin = (pin) => typeof pin === 'string' && /^\d{4}$/.test(pin);
const hashPin = (pin) => crypto.createHmac('sha256', getSetting('staff_pin_key')).update(pin).digest('hex');
export const staffByPin = (pin) =>
  isPin(pin) ? db.prepare('SELECT id, name, role FROM staff WHERE pin_hash = ? AND active = 1').get(hashPin(pin)) ?? null : null;
export const setStaffPin = (staffId, pin) => db.prepare('UPDATE staff SET pin_hash = ? WHERE id = ?').run(hashPin(pin), staffId);

// A PIN must be 4 digits, belong to one person only, and not be one of the shared screen PINs.
export function pinProblem(pin, staffId) {
  if (!isPin(pin)) return 'A PIN is exactly 4 digits';
  if (['pos', 'barista', 'kitchen', 'inventory'].some((role) => environmentSecretFor(role) === pin)) return "That's a shared screen PIN. Choose another.";
  const owner = db.prepare('SELECT name FROM staff WHERE pin_hash = ? AND active = 1 AND id != ?').get(hashPin(pin), staffId);
  return owner ? `${owner.name} already uses that PIN. Choose another.` : null;
}
export function randomPin(staffId) {
  for (;;) {
    const pin = String(crypto.randomInt(0, 10_000)).padStart(4, '0');
    if (!pinProblem(pin, staffId)) return pin;
  }
}

// One line of the PIN history. `screen` is the role of the screen it was typed on.
export function logPin(screen, staff, action, result, orderId = null, detail = null) {
  const now = new Date();
  db.prepare(
    `INSERT INTO pin_log (at, business_date, staff_id, staff_name, staff_role, screen, action, result, order_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(now.toISOString(), localDate(now), staff?.id ?? null, staff?.name ?? null, staff?.role ?? null, screen, action, result, orderId, detail);
  io.to(`${currentStore()}:admin`).emit('pin.used');
}

// Errors from a PIN check carry code 'pin', so the till's number pad stays open and shows why.
export class PinError extends Error {
  constructor(status, message) { super(message); this.status = status; this.code = 'pin'; }
}

// Checks the PIN typed to confirm a step. `needed` is the role whose PIN it must be (pos for sales and tabs,
// barista for bar orders). Wrong PINs count toward a 5-minute lock per device, like the login page.
// Returns the staff member, or throws a PinError.
export function checkPin(req, pin, needed, action, detail = null) {
  if (pin == null || pin === '') throw new PinError(403, `Enter your ${ROLE_NAME[needed].toLowerCase()} PIN`);
  const key = `${req.store}|${req.ip}|staff-pin`;
  const failure = loginFailures.get(key);
  if (failure?.lockedUntil > Date.now()) {
    throw new PinError(429, `Too many wrong PINs. Try again in ${Math.ceil((failure.lockedUntil - Date.now()) / 60_000)} min.`);
  }
  const refuse = (who, result, message) => {
    const count = (failure?.count ?? 0) + 1;
    loginFailures.set(key, count >= 5 ? { count: 0, lockedUntil: Date.now() + 5 * 60_000 } : { count });
    // Written just after the request: a refused sale rolls back its own writes (see dining-server.js
    // "captured_business_action"), and the history must keep the wrong attempt.
    const screen = req.role;
    setImmediate(() => logPin(screen, who, action, result, null, detail));
    throw new PinError(403, message);
  };
  const staff = staffByPin(String(pin));
  if (!staff) refuse(null, 'wrong', 'Wrong PIN');
  if (staff.role !== needed) {
    refuse(staff, 'denied', `That PIN is ${staff.name}'s (${ROLE_NAME[staff.role]}). Only a ${ROLE_NAME[needed].toLowerCase()}'s own PIN works here.`);
  }
  loginFailures.delete(key);
  return staff;
}

// The PIN step for one action, if the owner has it switched on (or a PIN was given anyway).
export const pinFor = (req, pin, needed, action, detail) =>
  pinsActive(needed) || pin ? checkPin(req, pin, needed, action, detail) : null;
