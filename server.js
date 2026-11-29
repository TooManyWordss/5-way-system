// Central backend: the POS sends orders here, the server saves them,
// then broadcasts them live to the kitchen display and the admin panel.
import express from 'express';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { builtInEvents } from './events.js';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
// Sales tax as a fraction, e.g. TAX_RATE=0.12 for 12%. Defaults to no tax.
const TAX_RATE = Number(process.env.TAX_RATE || 0);
// Printed receipts: extra lines under the café name (address, TIN…) and a closing line.
// Separate several lines with |, e.g. RECEIPT_HEADER="123 Rizal St, Manila|TIN 000-000-000-000"
const splitLines = (text) => text.split('|').map((l) => l.trim()).filter(Boolean);
const RECEIPT = {
  name: process.env.RECEIPT_NAME || 'Café Ambiente',
  header: splitLines(process.env.RECEIPT_HEADER || ''),
  footer: splitLines(process.env.RECEIPT_FOOTER || 'Thank you! Please come again.'),
};
// The barista bar prints its own receipts: own title, numbering (B-0001…) and closing lines.
const BARISTA_RECEIPT = {
  ...RECEIPT,
  title: process.env.BARISTA_RECEIPT_TITLE || 'Coffee Bar',
  header: splitLines(process.env.BARISTA_RECEIPT_HEADER ?? process.env.RECEIPT_HEADER ?? ''),
  footer: splitLines(process.env.BARISTA_RECEIPT_FOOTER || 'Listen for your number at the bar.|Enjoy your coffee!'),
};

// Each screen has its own code, set in .env. The admin can open every screen.
// BARISTA_PIN and INVENTORY_PIN are optional: without one, that screen opens with Face ID / fingerprint or the owner's login.
const SECRETS = {
  pos: process.env.POS_PIN,
  barista: process.env.BARISTA_PIN,
  inventory: process.env.INVENTORY_PIN,
  kitchen: process.env.KITCHEN_PIN,
  admin: process.env.ADMIN_PASSWORD,
};
const SESSION_SECRET = process.env.SESSION_SECRET;
const missing = ['POS_PIN', 'KITCHEN_PIN', 'ADMIN_PASSWORD', 'SESSION_SECRET'].filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

// ---------- Logins ----------

// How long each device stays logged in. Tablets stay in for a month;
// the owner's login is shorter because it's on a personal phone or laptop.
const SESSION_DAYS = { pos: 30, barista: 30, kitchen: 30, inventory: 30, admin: 7 };

const isRole = (role) => typeof role === 'string' && Object.hasOwn(SECRETS, role);
const can = (role, ...needs) => role === 'admin' || needs.includes(role);

// The two tills. Each keeps its own receipts, numbering and "today" view.
const STATION_OF_ROLE = { pos: 'cashier', barista: 'barista' };
const SELLERS = ['pos', 'barista'];
// The cashier or barista always sells from their own till; the owner says which screen they're on.
const stationOf = (req, asked) => STATION_OF_ROLE[req.role] ?? (asked === 'barista' ? 'barista' : 'cashier');
const receiptLabel = (o) => (o.station === 'barista' ? `B-${String(o.receipt_no).padStart(4, '0')}` : String(o.receipt_no));

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}

function safeEqual(a, b) {
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

// Staff who sign in with their own passkey get a shift-length session, so the next
// cashier has to sign in as themselves.
const STAFF_SESSION_HOURS = 16;

// Session cookie format: "<role>.<expiry ms>.<staff id, 0 for a shared PIN or the owner>.<signature>"
function makeSession(role, staffId = 0) {
  const ms = staffId ? STAFF_SESSION_HOURS * 3_600_000 : SESSION_DAYS[role] * 86_400_000;
  const value = `${role}.${Date.now() + ms}.${staffId}`;
  return { token: `${value}.${sign(value)}`, maxAgeSeconds: Math.round(ms / 1000) };
}

// Returns { role, staff } or null. Staff sessions end as soon as the owner removes that person.
function readSession(cookieHeader = '') {
  const cookie = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('session='));
  if (!cookie) return null;
  const parts = cookie.slice('session='.length).split('.');
  if (parts.length < 3 || parts.length > 4) return null; // 3 parts: sessions made before staff sign-in existed
  const [role, expires] = parts;
  const signature = parts.at(-1);
  if (!isRole(role) || !signature || !safeEqual(signature, sign(parts.slice(0, -1).join('.')))) return null;
  if (!(Number(expires) > Date.now())) return null;
  const staffId = parts.length === 4 ? Number(parts[2]) : 0;
  if (!staffId) return { role, staff: null };
  const staff = db.prepare('SELECT id, name, role FROM staff WHERE id = ? AND active = 1').get(staffId);
  return staff ? { role, staff } : null;
}

function sessionCookie(req, value, maxAgeSeconds) {
  return `session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${req.secure ? '; Secure' : ''}`;
}

function startSession(req, res, role, staffId = 0) {
  const { token, maxAgeSeconds } = makeSession(role, staffId);
  res.setHeader('Set-Cookie', sessionCookie(req, token, maxAgeSeconds));
}

function requireRole(...needs) {
  return (req, res, next) => {
    const session = readSession(req.headers.cookie);
    if (session && can(session.role, ...needs)) {
      req.role = session.role;
      req.staff = session.staff;
      return next();
    }
    res.status(401).json({ error: 'Please log in' });
  };
}

// Slow down PIN guessing: 5 wrong tries for one screen from one address locks it for 5 minutes.
// Counted per screen, so logging in to the POS doesn't reset failed admin attempts.
const loginFailures = new Map(); // "ip|role" -> { count, lockedUntil }


// ---------- Money and dates ----------

const CURRENCY = process.env.CURRENCY || 'PHP';
const moneyFormat = new Intl.NumberFormat('en-PH', { style: 'currency', currency: CURRENCY });
const money = (cents) => moneyFormat.format(cents / 100);

// Calendar date in the restaurant's time zone (set TZ), as YYYY-MM-DD.
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

// Start and end of a local day, as UTC ISO strings for querying created_at.
function dayRange(date = localDate()) {
  const [y, m, d] = date.split('-').map(Number);
  return [new Date(y, m - 1, d).toISOString(), new Date(y, m - 1, d + 1).toISOString()];
}


// ---------- Database ----------

// On the cloud host, DATA_DIR points at a persistent volume so sales survive redeploys.
const DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'data.db'));
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000; -- wait for a moment instead of failing if the file is briefly locked

  CREATE TABLE IF NOT EXISTS menu_items (
    id               INTEGER PRIMARY KEY,
    name             TEXT    NOT NULL,
    category         TEXT    NOT NULL,
    price_cents      INTEGER NOT NULL,
    sends_to_kitchen INTEGER NOT NULL DEFAULT 1,
    active           INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS orders (
    id                 INTEGER PRIMARY KEY,
    client_id          TEXT    NOT NULL UNIQUE,  -- generated by the POS; stops double-submits
    station            TEXT    NOT NULL DEFAULT 'cashier', -- cashier | barista: which till rang it up
    receipt_no         INTEGER NOT NULL,         -- numbered separately per station
    created_at         TEXT    NOT NULL,         -- ISO 8601, UTC
    payment_method     TEXT    NOT NULL,
    subtotal_cents     INTEGER NOT NULL,
    tax_cents          INTEGER NOT NULL,
    total_cents        INTEGER NOT NULL,
    kitchen_status     TEXT    NOT NULL,         -- new | preparing | ready | none | cancelled
    kitchen_started_at TEXT,
    kitchen_ready_at   TEXT,
    UNIQUE (station, receipt_no)
  );

  -- Name and price are copied at the time of sale so old receipts never change.
  CREATE TABLE IF NOT EXISTS order_items (
    id               INTEGER PRIMARY KEY,
    order_id         INTEGER NOT NULL REFERENCES orders(id),
    menu_item_id     INTEGER NOT NULL REFERENCES menu_items(id),
    name             TEXT    NOT NULL,
    unit_price_cents INTEGER NOT NULL,
    qty              INTEGER NOT NULL,
    sends_to_kitchen INTEGER NOT NULL
  );

  -- Everything worth auditing: voids, edits, menu approvals.
  CREATE TABLE IF NOT EXISTS activity_log (
    id            INTEGER PRIMARY KEY,
    at            TEXT    NOT NULL,
    business_date TEXT    NOT NULL,              -- local YYYY-MM-DD
    actor         TEXT    NOT NULL,              -- pos | admin | kitchen
    action        TEXT    NOT NULL,
    order_id      INTEGER,
    message       TEXT    NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
  CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
  CREATE INDEX IF NOT EXISTS idx_activity_date ON activity_log(business_date);
`);

// Columns added after the first version. ALTER keeps existing data.
function addMissingColumns(table, columns) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [name, definition] of Object.entries(columns)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}
addMissingColumns('menu_items', {
  status: "TEXT NOT NULL DEFAULT 'approved'", // pending | approved | rejected
  requested_by: 'TEXT',
  requested_at: 'TEXT',
  reviewed_at: 'TEXT',
  unavailable_since: 'TEXT', // set while staff have marked it unavailable (sold out); NULL = can be sold
});
addMissingColumns('orders', {
  status: "TEXT NOT NULL DEFAULT 'paid'", // paid | voided
  cash_tendered_cents: 'INTEGER',
  change_cents: 'INTEGER',
  void_reason: 'TEXT',
  voided_at: 'TEXT',
  voided_by: 'TEXT',
  edited_at: 'TEXT',
  edit_count: 'INTEGER NOT NULL DEFAULT 0',
  staff_id: 'INTEGER',   // who rang it up, when signed in with their own passkey
  staff_name: 'TEXT',
});
addMissingColumns('activity_log', { actor_name: 'TEXT' });

// Databases from before the barista bar numbered every receipt in one series (receipt_no UNIQUE).
// SQLite can't change a constraint in place, so copy the orders into a table that numbers each
// station separately. Every existing receipt was rung up at the cashier and keeps its number.
if (!db.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'station')) {
  const columns = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name).join(', ');
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE orders_new (
        id                  INTEGER PRIMARY KEY,
        client_id           TEXT    NOT NULL UNIQUE,
        station             TEXT    NOT NULL DEFAULT 'cashier',
        receipt_no          INTEGER NOT NULL,
        created_at          TEXT    NOT NULL,
        payment_method      TEXT    NOT NULL,
        subtotal_cents      INTEGER NOT NULL,
        tax_cents           INTEGER NOT NULL,
        total_cents         INTEGER NOT NULL,
        kitchen_status      TEXT    NOT NULL,
        kitchen_started_at  TEXT,
        kitchen_ready_at    TEXT,
        status              TEXT    NOT NULL DEFAULT 'paid',
        cash_tendered_cents INTEGER,
        change_cents        INTEGER,
        void_reason         TEXT,
        voided_at           TEXT,
        voided_by           TEXT,
        edited_at           TEXT,
        edit_count          INTEGER NOT NULL DEFAULT 0,
        staff_id            INTEGER,
        staff_name          TEXT,
        UNIQUE (station, receipt_no)
      );
      INSERT INTO orders_new (${columns}) SELECT ${columns} FROM orders;
      DROP TABLE orders;
      ALTER TABLE orders_new RENAME TO orders;
      CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
    `);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

db.exec(`
  -- Cashiers and kitchen staff who sign in with their own Face ID, Touch ID or fingerprint.
  CREATE TABLE IF NOT EXISTS staff (
    id         INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    role       TEXT    NOT NULL,              -- pos | barista | kitchen | inventory
    active     INTEGER NOT NULL DEFAULT 1,
    created_at TEXT    NOT NULL
  );

  -- One row per registered device. Only the public key is stored; fingerprints and
  -- faces never leave the device.
  CREATE TABLE IF NOT EXISTS passkeys (
    id           TEXT    PRIMARY KEY,         -- credential id, base64url
    staff_id     INTEGER REFERENCES staff(id),-- NULL for the owner
    role         TEXT    NOT NULL,            -- admin | pos | barista | kitchen
    public_key   BLOB    NOT NULL,
    counter      INTEGER NOT NULL DEFAULT 0,
    transports   TEXT,
    device       TEXT,
    created_at   TEXT    NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- The owner's own events (school days, concerts, a fiesta's exact dates…), shown with the built-in ones.
  CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    start_date TEXT    NOT NULL,              -- local YYYY-MM-DD
    end_date   TEXT    NOT NULL,
    kind       TEXT    NOT NULL,              -- iligan | national
    note       TEXT,
    created_at TEXT    NOT NULL
  );
`);

db.exec(`
  -- Stock the café keeps: staff update counts from the stock screen, the owner sets reorder levels.
  CREATE TABLE IF NOT EXISTS inventory_items (
    id         INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    unit       TEXT    NOT NULL,              -- kg, L, pcs, packs…
    quantity   REAL    NOT NULL DEFAULT 0,
    threshold  REAL    NOT NULL DEFAULT 0,    -- below this, it shows on the owner's "to buy" list
    active     INTEGER NOT NULL DEFAULT 1,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL,
    updated_by TEXT
  );

  -- Every change to a stock level, newest last.
  CREATE TABLE IF NOT EXISTS inventory_log (
    id             INTEGER PRIMARY KEY,
    item_id        INTEGER NOT NULL REFERENCES inventory_items(id),
    at             TEXT    NOT NULL,
    actor          TEXT    NOT NULL,          -- inventory | admin
    actor_name     TEXT,
    kind           TEXT    NOT NULL,          -- added | count | received | used | edited
    change         REAL    NOT NULL,
    quantity_after REAL    NOT NULL,
    note           TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_inventory_log_item ON inventory_log(item_id);
`);

db.exec(`
  -- The café floor seen from above: tables (2 or 4 seats) and landmarks such as the counter or the door.
  -- x, y, w and h are on a 1000 × 640 floor; the owner arranges them in the admin panel.
  CREATE TABLE IF NOT EXISTS floor_tables (
    id     INTEGER PRIMARY KEY,
    name   TEXT    NOT NULL,
    kind   TEXT    NOT NULL DEFAULT 'table',    -- table | landmark
    seats  INTEGER NOT NULL DEFAULT 4,          -- 2 or 4; 0 for a landmark
    x      REAL    NOT NULL,
    y      REAL    NOT NULL,
    w      REAL    NOT NULL,
    h      REAL    NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );

  -- A party at a table, from when they sat down until they left.
  CREATE TABLE IF NOT EXISTS seatings (
    id              INTEGER PRIMARY KEY,
    table_id        INTEGER NOT NULL,
    guests          INTEGER NOT NULL,
    vip             INTEGER NOT NULL DEFAULT 0,
    repeat_customer INTEGER NOT NULL DEFAULT 0,
    label           TEXT,                       -- optional name for the party, e.g. "Santos"
    arrived_at      TEXT    NOT NULL,
    left_at         TEXT,                       -- NULL while they're still at the table
    seated_by       TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_seatings_arrived ON seatings(arrived_at);

  -- Customer experience: a 1–5 rating and/or a comment, for a party at a table or a take-out receipt.
  CREATE TABLE IF NOT EXISTS feedback (
    id            INTEGER PRIMARY KEY,
    at            TEXT    NOT NULL,
    business_date TEXT    NOT NULL,
    seating_id    INTEGER,
    order_id      INTEGER,
    rating        INTEGER,
    comment       TEXT,
    actor         TEXT    NOT NULL,
    actor_name    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_feedback_date ON feedback(business_date);

  -- Extras and requests the till can put on an item: "Extra shot +₱30", "No onions" (₱0).
  CREATE TABLE IF NOT EXISTS addons (
    id          INTEGER PRIMARY KEY,
    name        TEXT    NOT NULL,
    price_cents INTEGER NOT NULL DEFAULT 0,
    categories  TEXT    NOT NULL DEFAULT '[]',  -- JSON list of menu categories it's offered for; [] = every item
    active      INTEGER NOT NULL DEFAULT 1
  );

  -- Discounts the owner sets up, e.g. Senior Citizen 20%. needs_id asks the till for the ID number and name.
  CREATE TABLE IF NOT EXISTS discounts (
    id       INTEGER PRIMARY KEY,
    name     TEXT    NOT NULL,
    percent  REAL    NOT NULL,
    needs_id INTEGER NOT NULL DEFAULT 0,
    active   INTEGER NOT NULL DEFAULT 1
  );

  -- What each change did, so the screen that made it can undo it (see Undo).
  CREATE TABLE IF NOT EXISTS undo_log (
    id            INTEGER PRIMARY KEY,
    at            TEXT    NOT NULL,
    business_date TEXT    NOT NULL,
    role          TEXT    NOT NULL,
    staff_id      INTEGER NOT NULL DEFAULT 0,
    label         TEXT    NOT NULL,
    kind          TEXT    NOT NULL,             -- restore | sale (undoing a sale voids it)
    changes       TEXT    NOT NULL,             -- JSON: [{ table, key, before, after }]
    undone_at     TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_undo_actor ON undo_log(role, staff_id, business_date);
`);
addMissingColumns('orders', {
  seating_id: 'INTEGER',          // the party at a table it was served to; NULL = take-out or counter
  discount_id: 'INTEGER',
  discount_name: 'TEXT',
  discount_percent: 'REAL',
  discount_cents: 'INTEGER NOT NULL DEFAULT 0',
  discount_ref: 'TEXT',           // ID number (Senior Citizen, PWD…)
  discount_holder: 'TEXT',        // name on the ID
});
addMissingColumns('order_items', {
  addons: "TEXT NOT NULL DEFAULT '[]'", // JSON [{ id, name, price_cents }] copied at the time of sale; unit_price_cents includes them
  note: 'TEXT',                          // "no ice", "sauce on the side"
  ready_at: 'TEXT',                      // the kitchen marked this line ready
});
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_seating ON orders(seating_id)');

// ---------- Staff PINs ----------
// Each staff member has a personal 4-digit PIN that only works for their own role: a kitchen PIN can't open the
// POS, a barista PIN can't confirm a sale. The barista bar sends orders to the cashier (bar_orders); the
// cashier takes the money and confirms them. Every use of a PIN, and every wrong one, goes in pin_log.
addMissingColumns('staff', { pin_hash: 'TEXT' }); // HMAC of the PIN; NULL until the owner sets one
addMissingColumns('orders', {
  sent_from: 'TEXT',      // 'barista' when the bar sent it to the cashier
  sent_by_id: 'INTEGER',  // the barista who sent it
  sent_by_name: 'TEXT',
  bar_order_id: 'INTEGER',
});
db.exec(`
  CREATE TABLE IF NOT EXISTS bar_orders (
    id             INTEGER PRIMARY KEY,
    client_id      TEXT    NOT NULL UNIQUE,
    created_at     TEXT    NOT NULL,
    business_date  TEXT    NOT NULL,
    staff_id       INTEGER,
    staff_name     TEXT,
    customer       TEXT,                       -- optional name so the cashier knows whose it is
    items          TEXT    NOT NULL,           -- JSON [{ menuItemId, qty, addons, note }] as the bar sent it
    discount       TEXT,                       -- JSON { id, ref, holder } or NULL
    table_choice   TEXT,                       -- JSON { tableId, mode, guests, … } or NULL
    total_cents    INTEGER NOT NULL,           -- at today's prices when sent; the cashier's sale is what counts
    status         TEXT    NOT NULL DEFAULT 'waiting', -- waiting | confirmed | cancelled
    order_id       INTEGER,
    closed_at      TEXT,
    closed_by      TEXT,
    cancel_reason  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bar_orders_date ON bar_orders(business_date);

  CREATE TABLE IF NOT EXISTS pin_log (
    id            INTEGER PRIMARY KEY,
    at            TEXT    NOT NULL,
    business_date TEXT    NOT NULL,
    staff_id      INTEGER,                     -- NULL when the PIN matched nobody
    staff_name    TEXT,
    staff_role    TEXT,                        -- the PIN owner's role
    screen        TEXT    NOT NULL,            -- the screen it was typed on: pos | barista | kitchen | inventory
    action        TEXT    NOT NULL,            -- sign-in | sale | bar-order | bar-cancel | bar-reject
    result        TEXT    NOT NULL,            -- ok | wrong | denied (right PIN, wrong role)
    order_id      INTEGER,
    detail        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_pin_log_date ON pin_log(business_date);
`);

const getSetting = (key, fallback) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? fallback;
const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
// The owner's password always works, so the owner can never be locked out.
const pinAllowed = (role) => role === 'admin' || getSetting(`pin_${role}`, '1') === '1';
// Whether sales and bar orders need a staff PIN. On unless the owner turns it off.
const orderPinsRequired = () => getSetting('order_pins', '1') === '1';

// PINs are stored as an HMAC with a random key kept in the database, so the same PIN gives the same hash
// (that's how a typed PIN finds its owner) but the table alone doesn't list the PINs.
if (!getSetting('pin_key', null)) setSetting('pin_key', crypto.randomBytes(32).toString('hex'));
const hashPin = (pin) => crypto.createHmac('sha256', getSetting('pin_key')).update(String(pin)).digest('hex');
const isPin = (pin) => typeof pin === 'string' && /^\d{4}$/.test(pin);
const staffByPin = (pin) =>
  isPin(pin) ? db.prepare('SELECT id, name, role FROM staff WHERE pin_hash = ? AND active = 1').get(hashPin(pin)) ?? null : null;

if (db.prepare('SELECT COUNT(*) AS n FROM menu_items').get().n === 0) {
  // Sample café menu in pesos. Bottled drinks skip the kitchen.
  const seed = [
    ['Brewed Coffee', 'Coffee', 110, 1],
    ['Americano', 'Coffee', 130, 1],
    ['Cappuccino', 'Coffee', 150, 1],
    ['Café Latte', 'Coffee', 160, 1],
    ['Spanish Latte', 'Coffee', 175, 1],
    ['Caramel Macchiato', 'Coffee', 180, 1],
    ['Iced Tea', 'Drinks', 95, 1],
    ['Bottled Water', 'Drinks', 40, 0],
    ['Soda in Can', 'Drinks', 65, 0],
    ['Tapsilog', 'Breakfast', 220, 1],
    ['Longsilog', 'Breakfast', 200, 1],
    ['Pancakes', 'Breakfast', 180, 1],
    ['Classic Burger', 'Mains', 250, 1],
    ['Clubhouse Sandwich', 'Mains', 240, 1],
    ['Carbonara', 'Mains', 260, 1],
    ['Chicken Wings', 'Mains', 280, 1],
    ['Fries', 'Snacks', 120, 1],
    ['Nachos', 'Snacks', 180, 1],
    ['Chocolate Cake', 'Desserts', 150, 0],
    ['Cheesecake', 'Desserts', 170, 0],
  ];
  const insert = db.prepare(
    'INSERT INTO menu_items (name, category, price_cents, sends_to_kitchen) VALUES (?, ?, ?, ?)'
  );
  for (const [name, category, pesos, kitchen] of seed) insert.run(name, category, pesos * 100, kitchen);
}

// A database made by an older build may already have floor_tables without these columns.
addMissingColumns('floor_tables', {
  name: "TEXT NOT NULL DEFAULT ''",
  kind: "TEXT NOT NULL DEFAULT 'table'",
  seats: 'INTEGER NOT NULL DEFAULT 4',
  x: 'REAL NOT NULL DEFAULT 0',
  y: 'REAL NOT NULL DEFAULT 0',
  w: 'REAL NOT NULL DEFAULT 100',
  h: 'REAL NOT NULL DEFAULT 100',
  active: 'INTEGER NOT NULL DEFAULT 1',
});

// A starting floor plan, add-ons and discounts, once. The owner changes them in the admin panel;
// removing them all doesn't bring the samples back.
if (getSetting('seeded_floor', '0') === '0') {
  const insert = db.prepare('INSERT INTO floor_tables (name, kind, seats, x, y, w, h) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run('Counter', 'landmark', 0, 40, 30, 320, 70);
  insert.run('Entrance', 'landmark', 0, 850, 580, 120, 40);
  [[50, 160], [250, 160], [450, 160], [50, 360], [250, 360]].forEach(([x, y], i) => insert.run(`T${i + 1}`, 'table', 4, x, y, 160, 110));
  [[460, 370], [580, 370], [700, 370], [820, 370]].forEach(([x, y], i) => insert.run(`T${i + 6}`, 'table', 2, x, y, 100, 100));
  insert.run('VIP 1', 'table', 4, 760, 150, 160, 110);
  setSetting('seeded_floor', '1');
}
if (getSetting('seeded_extras', '0') === '0') {
  const addon = db.prepare('INSERT INTO addons (name, price_cents, categories) VALUES (?, ?, ?)');
  for (const [name, pesos, categories] of [
    ['Extra shot', 30, ['Coffee']],
    ['Oat milk', 35, ['Coffee']],
    ['Less sugar', 0, ['Coffee', 'Drinks']],
    ['Less ice', 0, ['Coffee', 'Drinks']],
    ['Extra rice', 25, ['Breakfast', 'Mains']],
    ['Extra egg', 20, ['Breakfast']],
    ['Extra cheese', 25, ['Mains', 'Snacks']],
    ['No onions', 0, ['Breakfast', 'Mains', 'Snacks']],
  ]) addon.run(name, pesos * 100, JSON.stringify(categories));
  const discount = db.prepare('INSERT INTO discounts (name, percent, needs_id) VALUES (?, ?, ?)');
  discount.run('Senior Citizen', 20, 1);
  discount.run('PWD', 20, 1);
  setSetting('seeded_extras', '1');
}

function attachItems(orders) {
  if (orders.length === 0) return orders;
  const ids = orders.map((o) => o.id);
  const items = db
    .prepare(`SELECT * FROM order_items WHERE order_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
    .all(...ids);
  const byOrder = new Map(orders.map((o) => [o.id, { ...o, receipt_label: receiptLabel(o), table: null, items: [] }]));
  for (const item of items) byOrder.get(item.order_id).items.push({ ...item, addons: JSON.parse(item.addons || '[]') });
  // The table it was served to, and the party sitting there.
  const seatingIds = [...new Set(orders.map((o) => o.seating_id).filter(Boolean))];
  if (seatingIds.length) {
    const parties = new Map(db
      .prepare(`SELECT s.*, t.name AS table_name FROM seatings s LEFT JOIN floor_tables t ON t.id = s.table_id
                 WHERE s.id IN (${seatingIds.map(() => '?').join(',')})`)
      .all(...seatingIds).map((p) => [p.id, p]));
    for (const o of byOrder.values()) {
      const p = parties.get(o.seating_id);
      if (p) o.table = { seating_id: p.id, table_id: p.table_id, name: p.table_name, guests: p.guests, vip: p.vip, repeat: p.repeat_customer, label: p.label };
    }
  }
  return [...byOrder.values()];
}

function loadOrder(id) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  return order ? attachItems([order])[0] : null;
}

// `req` names who did it: the role, plus the staff member's name when they signed in as themselves.
function logActivity(req, action, message, orderId = null) {
  const now = new Date();
  db.prepare(
    'INSERT INTO activity_log (at, business_date, actor, actor_name, action, order_id, message) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(now.toISOString(), localDate(now), req.role, req.staff?.name ?? null, action, orderId, message);
}

// An error with the HTTP status to answer with, for checks deep inside a change.
const httpError = (status, message) => Object.assign(new Error(message), { status });
const cleanText = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);

function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---------- Undo ----------
// Every change made on a screen can be undone from that screen, by the same person, for the rest of the day.
// The rows a change touches are copied before and after it; undoing puts back only the columns it changed,
// and refuses if someone has changed those again since. The activity log and stock history are never
// rewritten: the undo is logged as a change of its own.

const KEY_OF = { settings: 'key' };
const keyOf = (table) => KEY_OF[table] ?? 'id';
// Rows these tables create are switched off rather than deleted when undone (their history stays linked).
const SOFT_DELETE = new Set(['floor_tables', 'addons', 'discounts', 'inventory_items']);
// Rows still pointed at by these can't be deleted by an undo.
const USED_BY = {
  seatings: [['orders', 'seating_id'], ['feedback', 'seating_id']],
  orders: [['order_items', 'order_id'], ['feedback', 'order_id']],
  menu_items: [['order_items', 'menu_item_id']],
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const readRows = ([table, where, ...params]) => db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(...params);

// Runs `change` in one transaction and saves how to undo it. `rows` returns the rows the change may touch as
// [table, where, ...params]; it's read before and after, so rows the change creates are found too (point the
// where at a variable the change fills in). `label` may be a function of the result.
// Returns { result, undo }, where undo is { id, label } for the screen's Undo button (null if nothing changed).
function undoable(req, label, rows, change, kind = 'restore') {
  return transaction(() => {
    const before = rows().map(readRows);
    const result = change();
    const specs = rows();
    const after = specs.map(readRows);
    const changes = [];
    const seen = new Set();
    specs.forEach(([table], i) => {
      const key = keyOf(table);
      const was = new Map(before[i].map((r) => [r[key], r]));
      const now = new Map(after[i].map((r) => [r[key], r]));
      for (const k of new Set([...was.keys(), ...now.keys()])) {
        if (seen.has(`${table}:${k}`)) continue;
        seen.add(`${table}:${k}`);
        const b = was.get(k) ?? null;
        const a = now.get(k) ?? null;
        if (!same(b, a)) changes.push({ table, key: k, before: b, after: a });
      }
    });
    if (!changes.length) return { result, undo: null };
    const text = typeof label === 'function' ? label(result) : label;
    const at = new Date();
    const id = Number(db.prepare(
      'INSERT INTO undo_log (at, business_date, role, staff_id, label, kind, changes) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(at.toISOString(), localDate(at), req.role, req.staff?.id ?? 0, text, kind, JSON.stringify(changes)).lastInsertRowid);
    return { result, undo: { id, label: text } };
  });
}

// Puts back what one undo_log entry changed. Throws a 409 if any of it has changed again since.
function restore(changes) {
  const current = (c) => db.prepare(`SELECT * FROM ${c.table} WHERE ${keyOf(c.table)} = ?`).get(c.key) ?? null;
  const changedColumns = (c) => Object.keys(c.before).filter((col) => !same(c.before[col], c.after[col]));
  const changedSince = () => httpError(409, "This was changed again since, so it can't be undone. Change it back by hand.");
  for (const c of changes) {
    const now = current(c);
    if (c.before && c.after) {
      if (!now || changedColumns(c).some((col) => !same(now[col], c.after[col]))) throw changedSince();
    } else if (c.after) {
      if (now && !same(now, c.after)) throw changedSince(); // created; if it's gone already there's nothing to do
    } else if (now) {
      throw changedSince(); // removed, and something new is there now
    }
  }
  // Removed rows come back first, then edits are reversed, then new rows go (children before parents).
  for (const c of changes.filter((c) => !c.after)) {
    const cols = Object.keys(c.before);
    db.prepare(`INSERT INTO ${c.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((col) => c.before[col]));
  }
  for (const c of changes.filter((c) => c.before && c.after)) {
    const cols = changedColumns(c);
    db.prepare(`UPDATE ${c.table} SET ${cols.map((col) => `${col} = ?`).join(', ')} WHERE ${keyOf(c.table)} = ?`)
      .run(...cols.map((col) => c.before[col]), c.key);
  }
  for (const c of changes.filter((c) => !c.before).reverse()) {
    if (!current(c)) continue;
    if (SOFT_DELETE.has(c.table)) {
      db.prepare(`UPDATE ${c.table} SET active = 0 WHERE id = ?`).run(c.key);
      continue;
    }
    for (const [child, column] of USED_BY[c.table] ?? []) {
      if (db.prepare(`SELECT 1 FROM ${child} WHERE ${column} = ? LIMIT 1`).get(c.key)) {
        throw httpError(409, "Something else was added to this since, so it can't be undone.");
      }
    }
    db.prepare(`DELETE FROM ${c.table} WHERE ${keyOf(c.table)} = ?`).run(c.key);
  }
}

// Everything that happened on one local day. Voided receipts are listed but not counted as sales.
// With a station, only that till's receipts (the cashier and barista each see their own).
function dayReport(date = localDate(), station = null) {
  const [from, to] = dayRange(date);
  // The bar's view also lists the orders it sent to the cashier (the cashier took the money, so they're cashier receipts).
  const onlyOf = (o = '') => (station === 'barista' ? ` AND (${o}station = 'barista' OR ${o}sent_from = 'barista')` : station ? ` AND ${o}station = ?` : '');
  const only = onlyOf();
  const range = station && station !== 'barista' ? [from, to, station] : [from, to];
  const summary = db
    .prepare(
      `SELECT COALESCE(SUM(status = 'paid'), 0)                                                    AS order_count,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN total_cents END), 0)                    AS gross_cents,
              COALESCE(SUM(CASE WHEN status = 'paid' AND payment_method = 'cash' THEN total_cents END), 0) AS cash_cents,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN tax_cents END), 0)                      AS tax_cents,
              COALESCE(SUM(status = 'voided'), 0)                                                 AS void_count,
              COALESCE(SUM(CASE WHEN status = 'voided' THEN total_cents END), 0)                  AS void_cents,
              COALESCE(SUM(edit_count > 0), 0)                                                    AS edited_count,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN discount_cents END), 0)                 AS discount_cents
         FROM orders WHERE created_at >= ? AND created_at < ?${only}`
    )
    .get(...range);
  const topItems = db
    .prepare(
      `SELECT MAX(oi.name) AS name, SUM(oi.qty) AS qty, SUM(oi.qty * oi.unit_price_cents) AS revenue_cents
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.created_at >= ? AND o.created_at < ? AND o.status = 'paid'${onlyOf('o.')}
        GROUP BY oi.menu_item_id
        ORDER BY qty DESC, revenue_cents DESC`
    )
    .all(...range);
  const orders = db
    .prepare(`SELECT * FROM orders WHERE created_at >= ? AND created_at < ?${only} ORDER BY created_at DESC, id DESC`)
    .all(...range);
  return { date, isToday: date === localDate(), summary, topItems, orders: attachItems(orders) };
}

// A sale saved on the iPad while offline arrives later but keeps the time it was rung up.
// Anything unbelievable (bad format, in the future, over 2 days old) falls back to now.
function saleTime(createdAt) {
  const now = Date.now();
  const time = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(time) || time > now + 5 * 60_000 || time < now - 2 * 86_400_000) {
    return new Date(now).toISOString();
  }
  return new Date(time).toISOString();
}

// ---------- HTTP + WebSocket ----------

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer);

// Only set TRUST_PROXY when running behind a hosting proxy (it supplies the real client IP and HTTPS).
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);

app.use(express.json());

// Used by the hosting provider to check the app is up.
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/vendor/webauthn.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js')));

// Stock is updated from its own screen, with its own login.
const STOCK_KEEPERS = ['inventory'];

// The app screens are only served to someone logged in with the right code.
// The barista bar is the POS page; it reads its station from the address.
const PAGE = { pos: 'pos', barista: 'pos', kitchen: 'kitchen', inventory: 'inventory', admin: 'admin' };
for (const [role, page] of Object.entries(PAGE)) {
  app.get(`/${role}`, (req, res) => {
    const current = readSession(req.headers.cookie);
    if (current && can(current.role, role)) return res.sendFile(path.join(__dirname, 'pages', `${page}.html`));
    res.redirect(`/login.html?role=${role}`);
  });
}

app.post('/api/login', (req, res) => {
  const { role, secret } = req.body ?? {};
  if (!isRole(role)) return res.status(400).json({ error: 'Unknown screen' });

  const key = `${req.ip}|${role}`;
  const failure = loginFailures.get(key);
  if (failure?.lockedUntil > Date.now()) {
    const minutes = Math.ceil((failure.lockedUntil - Date.now()) / 60_000);
    return res.status(429).json({ error: `Too many wrong attempts. Try again in ${minutes} min.` });
  }
  const fail = (status, error) => {
    const count = (failure?.count ?? 0) + 1;
    loginFailures.set(key, count >= 5 ? { count: 0, lockedUntil: Date.now() + 5 * 60_000 } : { count });
    return res.status(status).json({ error });
  };

  // A staff member's own 4-digit PIN opens their own screen only.
  const staff = role !== 'admin' ? staffByPin(secret) : null;
  if (staff) {
    if (staff.role !== role) {
      logPin({ role }, staff, 'sign-in', 'denied', null, `Tried to open the ${screenName(role)}`);
      return fail(403, `That PIN is for the ${screenName(staff.role)}. It can't open the ${screenName(role)}.`);
    }
    loginFailures.delete(key);
    logPin({ role }, staff, 'sign-in', 'ok');
    logActivity({ role, staff }, 'signed.in', `${staff.name} signed in with their PIN`);
    startSession(req, res, role, staff.id);
    return res.json({ role, home: `/${role}`, name: staff.name });
  }

  const shared = pinAllowed(role) && SECRETS[role];
  if (typeof secret !== 'string' || !shared || !safeEqual(secret, SECRETS[role])) {
    if (role !== 'admin' && isPin(secret)) logPin({ role }, null, 'sign-in', 'wrong');
    if (!shared && !isPin(secret)) {
      return res.status(403).json({ error: 'The shared PIN is turned off for this screen. Use your own 4-digit PIN, Face ID or fingerprint.' });
    }
    return fail(401, role === 'admin' ? 'Wrong password' : 'Wrong PIN');
  }

  loginFailures.delete(key);
  startSession(req, res, role);
  res.json({ role, home: `/${role}` });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
  res.json({ ok: true });
});

app.use('/api/menu', requireRole(...SELLERS));
app.use('/api/pos', requireRole(...SELLERS));
app.use('/api/kitchen', requireRole('kitchen'));
app.use('/api/inventory', requireRole(...STOCK_KEEPERS));
app.use('/api/admin', requireRole('admin'));

// ---------- Face ID, Touch ID and fingerprint (passkeys) ----------
// The device checks the face or finger; the server only checks a signature against the
// public key saved when the device was registered. Browsers allow this on HTTPS (or localhost) only.

const ROLE_LABEL = { admin: 'Owner', pos: 'Cashier', barista: 'Barista', kitchen: 'Kitchen', inventory: 'Inventory' };
const screenName = (role) => (role === 'admin' ? 'admin panel' : `${ROLE_LABEL[role].toLowerCase()} screen`);

// One line of the PIN history the owner reads. `req.role` is the screen it was typed on.
function logPin(req, staff, action, result, orderId = null, detail = null) {
  const now = new Date();
  db.prepare(
    `INSERT INTO pin_log (at, business_date, staff_id, staff_name, staff_role, screen, action, result, order_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(now.toISOString(), localDate(now), staff?.id ?? null, staff?.name ?? null, staff?.role ?? null, req.role, action, result, orderId, detail);
  io.to('admin').emit('pin.used');
}

// Checks the PIN typed to confirm a step. `needed` is the role whose PIN it must be: a cashier confirms sales,
// a barista sends bar orders. Wrong PINs count toward a 5-minute lock, like the login page.
const pinError = (status, message) => Object.assign(httpError(status, message), { pin: true });
function checkPin(req, pin, needed, action, detail = null) {
  if (pin == null || pin === '') throw pinError(403, `Enter your ${ROLE_LABEL[needed].toLowerCase()} PIN`);
  const key = `${req.ip}|staff-pin`;
  const failure = loginFailures.get(key);
  if (failure?.lockedUntil > Date.now()) {
    throw pinError(429, `Too many wrong PINs. Try again in ${Math.ceil((failure.lockedUntil - Date.now()) / 60_000)} min.`);
  }
  const refuse = (who, result, message) => {
    const count = (failure?.count ?? 0) + 1;
    loginFailures.set(key, count >= 5 ? { count: 0, lockedUntil: Date.now() + 5 * 60_000 } : { count });
    logPin(req, who, action, result, null, detail);
    throw pinError(403, message);
  };
  const staff = staffByPin(pin);
  if (!staff) refuse(null, 'wrong', 'Wrong PIN');
  if (staff.role !== needed) {
    refuse(staff, 'denied', `That PIN is ${staff.name}'s (${ROLE_LABEL[staff.role]}). Only a ${ROLE_LABEL[needed].toLowerCase()}'s own PIN works here.`);
  }
  loginFailures.delete(key);
  return staff;
}

// Passkeys belong to one web address. RP_ID / RP_ORIGIN override it when needed.
function relyingParty(req) {
  return {
    rpID: process.env.RP_ID || req.hostname,
    origin: process.env.RP_ORIGIN || `${req.protocol}://${req.get('host')}`,
  };
}

// Each sign-in or setup attempt gets a one-time challenge, valid for 5 minutes.
const challenges = new Map(); // id -> { challenge, expires, ...details }
function rememberChallenge(challenge, details = {}) {
  for (const [id, c] of challenges) if (c.expires < Date.now()) challenges.delete(id);
  const id = crypto.randomBytes(16).toString('base64url');
  challenges.set(id, { challenge, expires: Date.now() + 5 * 60_000, ...details });
  return id;
}
function takeChallenge(id) {
  const c = challenges.get(id);
  challenges.delete(id);
  return c && c.expires > Date.now() ? c : null;
}

// Setup codes: the owner makes one for a staff member, who types it on their tablet once.
const setupCodes = new Map(); // code -> { staffId, expires }
function makeSetupCode(staffId) {
  for (const [code, c] of setupCodes) if (c.staffId === staffId || c.expires < Date.now()) setupCodes.delete(code);
  const code = String(crypto.randomInt(0, 100_000_000)).padStart(8, '0');
  const expires = Date.now() + 15 * 60_000;
  setupCodes.set(code, { staffId, expires });
  return { code, expiresAt: new Date(expires).toISOString() };
}

const transportsOf = (row) => (row.transports ? JSON.parse(row.transports) : undefined);

async function registrationOptions(req, { role, staff }) {
  const name = staff ? staff.name : 'Owner';
  const existing = db.prepare('SELECT id, transports FROM passkeys WHERE role = ? AND staff_id IS ?').all(role, staff?.id ?? null);
  const options = await generateRegistrationOptions({
    rpName: RECEIPT.name,
    rpID: relyingParty(req).rpID,
    userName: `${name} (${ROLE_LABEL[role]})`,
    userDisplayName: name,
    userID: new TextEncoder().encode(staff ? `staff-${staff.id}` : 'owner'),
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: transportsOf(p) })), // same device twice
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { options, challengeId: rememberChallenge(options.challenge, { purpose: 'register', role, staffId: staff?.id ?? null }) };
}

// Which sign-in methods the login page should offer for a screen.
app.get('/api/login-options', (req, res) => {
  const role = isRole(req.query.role) ? req.query.role : 'admin';
  const { n } = db
    .prepare(
      `SELECT COUNT(*) AS n FROM passkeys p LEFT JOIN staff s ON s.id = p.staff_id
        WHERE (p.role = ? OR p.role = 'admin') AND (p.staff_id IS NULL OR s.active = 1)`
    )
    .get(role);
  const staffPins = role !== 'admin' && !!db.prepare('SELECT 1 FROM staff WHERE role = ? AND active = 1 AND pin_hash IS NOT NULL').get(role);
  res.json({ pin: (pinAllowed(role) && !!SECRETS[role]) || staffPins, passkeys: n > 0 });
});

// Who is signed in on this device.
app.get('/api/me', (req, res) => {
  const session = readSession(req.headers.cookie);
  if (!session) return res.status(401).json({ error: 'Please log in' });
  res.json({ role: session.role, name: session.staff?.name ?? null });
});

// Staff, step 1: the setup code from the owner starts registering this device.
app.post('/api/passkeys/setup', async (req, res) => {
  const key = `${req.ip}|setup`;
  const failure = loginFailures.get(key);
  if (failure?.lockedUntil > Date.now()) return res.status(429).json({ error: 'Too many wrong codes. Try again in a few minutes.' });

  const entry = setupCodes.get(String(req.body?.code ?? '').replace(/\D/g, ''));
  const staff = entry && entry.expires > Date.now()
    ? db.prepare('SELECT * FROM staff WHERE id = ? AND active = 1').get(entry.staffId)
    : null;
  if (!staff) {
    const count = (failure?.count ?? 0) + 1;
    loginFailures.set(key, count >= 5 ? { count: 0, lockedUntil: Date.now() + 5 * 60_000 } : { count });
    return res.status(400).json({ error: 'That code is wrong or has expired. Ask the owner for a new one.' });
  }
  loginFailures.delete(key);
  const { options, challengeId } = await registrationOptions(req, { role: staff.role, staff });
  challenges.get(challengeId).code = String(req.body.code).replace(/\D/g, '');
  res.json({ options, challengeId, name: staff.name });
});

// Owner, step 1: add Face ID / Touch ID on the device the owner is using now.
app.post('/api/admin/passkeys/options', requireRole('admin'), async (req, res) => {
  res.json(await registrationOptions(req, { role: 'admin', staff: null }));
});

// Step 2 for both: save the new passkey. Staff are signed in straight away.
app.post('/api/passkeys/register', async (req, res) => {
  const c = takeChallenge(req.body?.challengeId);
  if (!c || c.purpose !== 'register') return res.status(400).json({ error: 'Setup timed out. Start again.' });
  if (c.role === 'admin' && readSession(req.headers.cookie)?.role !== 'admin') return res.status(401).json({ error: 'Please log in' });
  if (c.staffId && !setupCodes.has(c.code)) return res.status(400).json({ error: 'That code was already used or has expired.' });

  const { rpID, origin } = relyingParty(req);
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: req.body.response,
      expectedChallenge: c.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch (err) {
    return res.status(400).json({ error: `Could not set up: ${err.message}` });
  }
  if (!verification.verified) return res.status(400).json({ error: 'Could not set up this device' });

  const { credential } = verification.registrationInfo;
  const device = typeof req.body.device === 'string' ? req.body.device.slice(0, 40) : null;
  db.prepare(
    `INSERT INTO passkeys (id, staff_id, role, public_key, counter, transports, device, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(credential.id, c.staffId, c.role, credential.publicKey, credential.counter,
    credential.transports ? JSON.stringify(credential.transports) : null, device, new Date().toISOString());

  if (c.staffId) {
    setupCodes.delete(c.code);
    const staff = db.prepare('SELECT id, name, role FROM staff WHERE id = ?').get(c.staffId);
    logActivity({ role: staff.role, staff }, 'passkey.added', `${staff.name} set up fingerprint / Face ID sign-in${device ? ` on ${device}` : ''}`);
    startSession(req, res, staff.role, staff.id);
    io.to('admin').emit('security.updated');
    return res.json({ home: `/${staff.role}`, name: staff.name });
  }
  logActivity({ role: 'admin' }, 'passkey.added', `Owner set up fingerprint / Face ID sign-in${device ? ` on ${device}` : ''}`);
  res.json({ ok: true });
});

// Sign in, step 1: the device shows its Face ID / fingerprint prompt and the passkeys it has.
app.post('/api/passkeys/login/options', async (req, res) => {
  const options = await generateAuthenticationOptions({ rpID: relyingParty(req).rpID, userVerification: 'required' });
  res.json({ options, challengeId: rememberChallenge(options.challenge, { purpose: 'login' }) });
});

// Sign in, step 2: check the signature, then open the screen as that person.
app.post('/api/passkeys/login', async (req, res) => {
  const { challengeId, response, role } = req.body ?? {};
  const c = takeChallenge(challengeId);
  if (!c || c.purpose !== 'login') return res.status(400).json({ error: 'Sign-in timed out. Try again.' });
  const wanted = isRole(role) ? role : 'admin';

  const passkey = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(String(response?.id ?? ''));
  if (!passkey) return res.status(401).json({ error: 'This fingerprint / Face ID sign-in was removed. Ask the owner to set it up again.' });
  const staff = passkey.staff_id ? db.prepare('SELECT id, name, role FROM staff WHERE id = ? AND active = 1').get(passkey.staff_id) : null;
  if (passkey.staff_id && !staff) return res.status(401).json({ error: 'This staff member was removed.' });
  if (!can(passkey.role, wanted)) {
    return res.status(403).json({ error: `${staff?.name ?? 'This person'} can't open the ${ROLE_LABEL[wanted] === 'Owner' ? 'admin panel' : ROLE_LABEL[wanted].toLowerCase() + ' screen'}.` });
  }

  const { rpID, origin } = relyingParty(req);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: c.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: { id: passkey.id, publicKey: new Uint8Array(passkey.public_key), counter: passkey.counter, transports: transportsOf(passkey) },
      requireUserVerification: true,
    });
  } catch (err) {
    return res.status(401).json({ error: `Sign-in failed: ${err.message}` });
  }
  if (!verification.verified) return res.status(401).json({ error: 'Sign-in failed' });

  db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?')
    .run(verification.authenticationInfo.newCounter, new Date().toISOString(), passkey.id);
  if (staff) logActivity({ role: staff.role, staff }, 'signed.in', `${staff.name} signed in`);
  startSession(req, res, passkey.role, staff?.id ?? 0);
  res.json({ home: `/${wanted}`, name: staff?.name ?? 'Owner' });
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
  res.json({ staff, passkeys, pin: pinSettings(), pinSet: Object.fromEntries(PIN_ROLES.map((role) => [role, !!SECRETS[role]])),
    orderPins: orderPinsRequired() });
});

// A PIN must be 4 digits, belong to one person only, and not be one of the shared screen PINs.
function pinProblem(pin, staffId) {
  if (!isPin(pin)) return 'A PIN is exactly 4 digits';
  if (Object.values(SECRETS).some((secret) => secret === pin)) return "That's a shared screen PIN. Choose another.";
  const owner = db.prepare('SELECT name FROM staff WHERE pin_hash = ? AND active = 1 AND id != ?').get(hashPin(pin), staffId);
  return owner ? `${owner.name} already uses that PIN. Choose another.` : null;
}
function randomPin(staffId) {
  for (;;) {
    const pin = String(crypto.randomInt(0, 10_000)).padStart(4, '0');
    if (!pinProblem(pin, staffId)) return pin;
  }
}
function setStaffPin(staffId, pin) {
  db.prepare('UPDATE staff SET pin_hash = ? WHERE id = ?').run(hashPin(pin), staffId);
}

// Set or change someone's PIN. Leave `pin` out to have one made up. The PIN is shown to the owner once.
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

// Turn the PIN step for sales and bar orders on or off.
app.post('/api/admin/order-pins', (req, res) => {
  if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'on must be true or false' });
  setSetting('order_pins', req.body.on ? '1' : '0');
  io.to(['pos', 'barista']).emit('menu.updated');
  logActivity(req, 'settings.changed', req.body.on ? 'Staff PINs are now needed for sales and bar orders' : 'Turned off staff PINs for sales and bar orders');
  res.json({ orderPins: orderPinsRequired() });
});

// Every time a staff PIN was used (or a wrong one typed) on one day, newest first, and a count per person.
app.get('/api/admin/pin-log', (req, res) => {
  const date = isDate(req.query.date) ? req.query.date : localDate();
  const entries = db.prepare(
    `SELECT l.*, o.station, o.receipt_no FROM pin_log l LEFT JOIN orders o ON o.id = l.order_id
      WHERE l.business_date = ? ORDER BY l.id DESC`
  ).all(date).map((l) => ({ ...l, receipt_label: l.receipt_no ? receiptLabel(l) : null }));
  const people = db.prepare(
    `SELECT staff_id, MAX(staff_name) AS name, MAX(staff_role) AS role,
            SUM(result = 'ok') AS uses, SUM(result = 'ok' AND action = 'sign-in') AS sign_ins,
            SUM(result = 'ok' AND action = 'sale') AS sales, SUM(result = 'ok' AND action = 'bar-order') AS bar_orders,
            SUM(result = 'denied') AS denied, MIN(at) AS first_at, MAX(at) AS last_at
       FROM pin_log WHERE business_date = ? AND staff_id IS NOT NULL GROUP BY staff_id ORDER BY name`
  ).all(date);
  const wrong = db.prepare("SELECT COUNT(*) AS n FROM pin_log WHERE business_date = ? AND result = 'wrong'").get(date).n;
  res.json({ date, entries, people, wrong });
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
  for (const [code, c] of setupCodes) if (c.staffId === staff.id) setupCodes.delete(code);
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

// Shared PINs per staff screen: allowed by the owner, and whether one is set in .env at all.
const PIN_ROLES = ['pos', 'barista', 'kitchen', 'inventory'];
const pinSettings = () => Object.fromEntries(PIN_ROLES.map((role) => [role, pinAllowed(role)]));

// Turn a shared staff-screen PIN on or off.
app.post('/api/admin/sign-in-settings', (req, res) => {
  for (const role of PIN_ROLES) {
    if (typeof req.body?.[role] !== 'boolean') continue;
    setSetting(`pin_${role}`, req.body[role] ? '1' : '0');
    logActivity(req, 'settings.changed', `${req.body[role] ? 'Allowed' : 'Turned off'} the shared ${ROLE_LABEL[role].toLowerCase()} PIN`);
  }
  res.json(pinSettings());
});

// ---------- Menu ----------

app.get('/api/menu', (req, res) => {
  const items = db
    .prepare(
      `SELECT id, name, category, price_cents, unavailable_since IS NULL AS available FROM menu_items
        WHERE active = 1 AND status = 'approved' ORDER BY category, id`
    )
    .all();
  // Shown greyed out on the POS so staff can see what's waiting.
  const pending = db
    .prepare("SELECT id, name, category, price_cents FROM menu_items WHERE status = 'pending' ORDER BY id")
    .all();
  res.json({
    taxRate: TAX_RATE,
    receipt: stationOf(req, req.query.station) === 'barista' ? BARISTA_RECEIPT : RECEIPT,
    items,
    pending,
    addons: activeAddons(),
    discounts: activeDiscounts(),
    orderPins: orderPinsRequired(), // the till asks for a staff PIN before a sale or bar order
  });
});

// Checks a proposed or edited menu item. Returns an error message, or null if it's fine.
function menuItemProblem({ name, category, priceCents }, ignoreId = 0) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) return 'Name must be 1–60 characters';
  if (typeof category !== 'string' || !category.trim() || category.trim().length > 30) {
    return 'Category must be 1–30 characters';
  }
  if (!Number.isInteger(priceCents) || priceCents <= 0 || priceCents > 1_000_000) return 'Enter a valid price';
  const duplicate = db
    .prepare(
      `SELECT status FROM menu_items
        WHERE lower(name) = lower(?) AND id != ? AND active = 1 AND status IN ('approved', 'pending')`
    )
    .get(name.trim(), ignoreId);
  if (duplicate) {
    return duplicate.status === 'pending' ? `"${name.trim()}" is already waiting for approval` : `"${name.trim()}" is already on the menu`;
  }
  return null;
}

// Staff propose a new item from the POS. The owner's own requests skip the queue.
app.post('/api/menu/requests', (req, res) => {
  const { name, category, priceCents, sendsToKitchen } = req.body ?? {};
  const problem = menuItemProblem({ name, category, priceCents });
  if (problem) return res.status(400).json({ error: problem });

  const status = req.role === 'admin' ? 'approved' : 'pending';
  const now = new Date().toISOString();
  let id = 0;
  const { result: item, undo } = undoable(req, `${status === 'pending' ? 'Requested' : 'Added'} menu item ${name.trim()}`,
    () => [['menu_items', 'id = ?', id]], () => {
      id = Number(
        db
          .prepare(
            `INSERT INTO menu_items (name, category, price_cents, sends_to_kitchen, status, requested_by, requested_at, reviewed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(name.trim(), category.trim(), priceCents, sendsToKitchen === false ? 0 : 1, status, req.role, now,
            status === 'approved' ? now : null)
          .lastInsertRowid
      );
      const item = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id);
      logActivity(req, status === 'pending' ? 'menu.requested' : 'menu.added',
        `${status === 'pending' ? 'Requested' : 'Added'} menu item ${item.name} (${item.category}) at ${money(item.price_cents)}`);
      return item;
    });

  if (status === 'pending') io.to('admin').emit('menu.requested', item);
  io.to(['pos', 'barista', 'admin']).emit('menu.updated');
  res.status(201).json({ ...item, undo });
});

// ---------- Inventory ----------

// Quantities can be fractions (2.5 kg), kept to 3 decimals so sums don't drift.
const roundQty = (n) => Math.round(n * 1000) / 1000;
const isQty = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1_000_000;
const isLow = (item) => item.quantity < item.threshold;
const qtyText = (item, n = item.quantity) => `${roundQty(n)} ${item.unit}`;

function inventoryItems() {
  return db.prepare('SELECT * FROM inventory_items WHERE active = 1 ORDER BY lower(name)').all()
    .map((i) => ({ ...i, low: isLow(i) }));
}

function inventoryProblem({ name, unit }, ignoreId = 0) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) return 'Name must be 1–60 characters';
  if (typeof unit !== 'string' || !unit.trim() || unit.trim().length > 20) return 'Unit must be 1–20 characters, e.g. kg, L, pcs';
  if (db.prepare('SELECT 1 FROM inventory_items WHERE lower(name) = lower(?) AND id != ? AND active = 1').get(name.trim(), ignoreId)) {
    return `"${name.trim()}" is already in the inventory`;
  }
  return null;
}

function logStock(req, item, kind, change, note = null) {
  db.prepare(
    `INSERT INTO inventory_log (item_id, at, actor, actor_name, kind, change, quantity_after, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(item.id, new Date().toISOString(), req.role, req.staff?.name ?? null, kind, roundQty(change), item.quantity, note);
}

// Tells every screen the stock changed, and alerts the owner when an item has just dropped below its level.
function announceStock(req, before, after) {
  io.to([...STOCK_KEEPERS, 'admin']).emit('inventory.updated', { ...after, low: isLow(after) });
  if (isLow(after) && !(before && isLow(before))) {
    io.to('admin').emit('inventory.low', { ...after, low: true });
    logActivity(req, 'inventory.low', `Low stock: ${after.name} is at ${qtyText(after)} (reorder below ${qtyText(after, after.threshold)})`);
  }
}

app.get('/api/inventory', (req, res) => res.json(inventoryItems()));

// Staff and the owner add an item with its current stock and the level to reorder at.
app.post('/api/inventory/items', (req, res) => {
  const { name, unit, quantity, threshold } = req.body ?? {};
  const problem = inventoryProblem({ name, unit });
  if (problem) return res.status(400).json({ error: problem });
  if (!isQty(quantity)) return res.status(400).json({ error: 'Enter how much is in stock now' });
  if (!isQty(threshold)) return res.status(400).json({ error: 'Enter the level to reorder at' });
  const now = new Date().toISOString();
  let id = 0;
  const { result: item, undo } = undoable(req, `Added stock item ${name.trim()}`, () => [['inventory_items', 'id = ?', id]], () => {
    id = Number(db.prepare(
      `INSERT INTO inventory_items (name, unit, quantity, threshold, created_at, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(name.trim(), unit.trim(), roundQty(quantity), roundQty(threshold), now, now, req.staff?.name ?? ROLE_LABEL[req.role]).lastInsertRowid);
    const item = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id);
    logStock(req, item, 'added', item.quantity);
    return item;
  });
  announceStock(req, null, item);
  res.status(201).json({ ...item, low: isLow(item), undo });
});

// Staff update a stock level: a fresh count, a delivery received, or some used up or thrown away.
app.post('/api/inventory/:id/stock', (req, res) => {
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const { kind, amount } = req.body ?? {};
  const note = typeof req.body?.note === 'string' && req.body.note.trim() ? req.body.note.trim().slice(0, 140) : null;
  if (!['count', 'received', 'used'].includes(kind)) return res.status(400).json({ error: 'Choose count, received or used' });
  if (!isQty(amount) || (kind !== 'count' && amount === 0)) return res.status(400).json({ error: 'Enter an amount' });
  if (kind === 'used' && amount > item.quantity + 1e-9) {
    return res.status(400).json({ error: `Only ${qtyText(item)} recorded. Do a count instead if that's wrong.` });
  }

  const quantity = roundQty(kind === 'count' ? amount : kind === 'received' ? item.quantity + amount : item.quantity - amount);
  const verb = { count: 'Counted', received: 'Received', used: 'Used' }[kind];
  const { result: updated, undo } = undoable(req, `${verb} ${item.name}: ${qtyText(item)} → ${qtyText(item, quantity)}`,
    () => [['inventory_items', 'id = ?', item.id]], () => {
      db.prepare('UPDATE inventory_items SET quantity = ?, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(quantity, new Date().toISOString(), req.staff?.name ?? ROLE_LABEL[req.role], item.id);
      const updated = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(item.id);
      logStock(req, updated, kind, quantity - item.quantity, note);
      return updated;
    });
  announceStock(req, item, updated);
  res.json({ ...updated, low: isLow(updated), undo });
});

// Owner: everything in stock plus the latest changes.
app.get('/api/admin/inventory', (req, res) => {
  const log = db.prepare(
    `SELECT l.*, i.name, i.unit FROM inventory_log l JOIN inventory_items i ON i.id = l.item_id
      ORDER BY l.id DESC LIMIT 40`
  ).all();
  res.json({ items: inventoryItems(), log });
});

// Owner: rename, change the unit or the reorder level.
app.patch('/api/admin/inventory/:id', (req, res) => {
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const edited = { name: req.body?.name ?? item.name, unit: req.body?.unit ?? item.unit, threshold: req.body?.threshold ?? item.threshold };
  const problem = inventoryProblem(edited, item.id);
  if (problem) return res.status(400).json({ error: problem });
  if (!isQty(edited.threshold)) return res.status(400).json({ error: 'Enter a valid reorder level' });
  const { result: updated, undo } = undoable(req, `Changed ${item.name}`, () => [['inventory_items', 'id = ?', item.id]], () => {
    db.prepare('UPDATE inventory_items SET name = ?, unit = ?, threshold = ? WHERE id = ?')
      .run(edited.name.trim(), edited.unit.trim(), roundQty(edited.threshold), item.id);
    const updated = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(item.id);
    if (updated.threshold !== item.threshold) {
      logStock(req, updated, 'edited', 0, `Reorder level ${qtyText(item, item.threshold)} → ${qtyText(updated, updated.threshold)}`);
    }
    return updated;
  });
  announceStock(req, item, updated);
  res.json({ ...updated, low: isLow(updated), undo });
});

// Owner: stop tracking an item. Its history stays.
app.delete('/api/admin/inventory/:id', (req, res) => {
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const { undo } = undoable(req, `Stopped tracking ${item.name}`, () => [['inventory_items', 'id = ?', item.id]], () => {
    db.prepare('UPDATE inventory_items SET active = 0 WHERE id = ?').run(item.id);
    logActivity(req, 'inventory.removed', `Stopped tracking ${item.name}`);
  });
  io.to([...STOCK_KEEPERS, 'admin']).emit('inventory.updated', { ...item, active: 0 });
  res.json({ ok: true, undo });
});

// Cashier or barista: mark an item unavailable (sold out, machine down…) or available again.
// Every till sees it straight away.
app.post('/api/menu/:id/availability', (req, res) => {
  const item = db.prepare("SELECT * FROM menu_items WHERE id = ? AND active = 1 AND status = 'approved'").get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const { available } = req.body ?? {};
  if (typeof available !== 'boolean') return res.status(400).json({ error: 'available must be true or false' });
  if (available === (item.unavailable_since === null)) return res.json({ id: item.id, available });
  const text = `Marked ${item.name} ${available ? 'available again' : 'unavailable'}`;
  const { undo } = undoable(req, text, () => [['menu_items', 'id = ?', item.id]], () => {
    db.prepare('UPDATE menu_items SET unavailable_since = ? WHERE id = ?').run(available ? null : new Date().toISOString(), item.id);
    logActivity(req, available ? 'menu.available' : 'menu.unavailable', text);
  });
  io.to(['pos', 'barista', 'admin']).emit('menu.updated');
  res.json({ id: item.id, available, undo });
});

// ---------- Add-ons and discounts ----------

const findAddon = db.prepare('SELECT * FROM addons WHERE id = ?');
const findDiscount = db.prepare('SELECT * FROM discounts WHERE id = ?');
const activeAddons = () => db.prepare('SELECT * FROM addons WHERE active = 1 ORDER BY name').all()
  .map((a) => ({ ...a, categories: JSON.parse(a.categories) }));
const activeDiscounts = () => db.prepare('SELECT * FROM discounts WHERE active = 1 ORDER BY name').all();
const offeredFor = (addon, category) => {
  const categories = JSON.parse(addon.categories);
  return categories.length === 0 || categories.includes(category);
};

// The add-ons and note on one line from the till, priced from the database. `strict` (edits) also checks the
// add-on is still offered for that item; a new sale may have been saved offline before the owner changed it.
function readExtras(raw, menuItem, { strict = false } = {}) {
  const ids = raw?.addons ?? [];
  if (!Array.isArray(ids) || ids.length > 12) throw httpError(400, `Too many add-ons on ${menuItem.name}`);
  const addons = ids.map((id) => {
    const addon = findAddon.get(Number(id));
    if (!addon || (strict && (!addon.active || !offeredFor(addon, menuItem.category)))) {
      throw httpError(400, `That add-on isn't offered for ${menuItem.name} any more`);
    }
    return { id: addon.id, name: addon.name, price_cents: addon.price_cents };
  }).sort((a, b) => a.id - b.id);
  const unit = menuItem.price_cents + addons.reduce((n, a) => n + a.price_cents, 0);
  return { addons, note: cleanText(raw?.note, 80), unit };
}

// The discount the till chose: { id, ref, holder }, or null for none. Discounts set up to need an ID
// (Senior Citizen, PWD) need the ID number and the name on it.
function readDiscount(raw) {
  if (raw == null) return null;
  const d = findDiscount.get(Number(raw.id));
  if (!d) throw httpError(400, 'That discount is no longer offered');
  const ref = cleanText(raw.ref, 40);
  const holder = cleanText(raw.holder, 60);
  if (d.needs_id && (!ref || !holder)) throw httpError(400, `${d.name} needs the ID number and the name on the ID`);
  return { id: d.id, name: d.name, percent: d.percent, ref, holder };
}

// The discount comes off before tax. The tills work it out the same way.
function totalsOf(subtotal, percent = 0) {
  const discount = Math.round((subtotal * (percent ?? 0)) / 100);
  const tax = Math.round((subtotal - discount) * TAX_RATE);
  return { subtotal, discount, tax, total: subtotal - discount + tax };
}

// ---------- Floor plan and tables ----------

const FLOOR = { w: 1000, h: 640 };
const findFloorTable = db.prepare("SELECT * FROM floor_tables WHERE id = ? AND kind = 'table' AND active = 1");
const findOpenParty = db.prepare('SELECT * FROM seatings WHERE id = ? AND left_at IS NULL');
const openSeating = (tableId) =>
  db.prepare('SELECT * FROM seatings WHERE table_id = ? AND left_at IS NULL ORDER BY id DESC LIMIT 1').get(tableId) ?? null;

// What the tables screen shows: the floor, and each party still seated with their orders.
function floorState() {
  const tables = db.prepare('SELECT * FROM floor_tables WHERE active = 1 ORDER BY id').all();
  const parties = db.prepare('SELECT * FROM seatings WHERE left_at IS NULL ORDER BY id').all();
  const ids = parties.map((p) => p.id);
  const orders = ids.length
    ? attachItems(db.prepare(`SELECT * FROM orders WHERE seating_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, id`).all(...ids))
    : [];
  for (const p of parties) {
    p.orders = orders.filter((o) => o.seating_id === p.id);
    p.spent_cents = p.orders.filter((o) => o.status === 'paid').reduce((n, o) => n + o.total_cents, 0);
  }
  return { floor: FLOOR, tables, parties, now: new Date().toISOString() };
}
const announceFloor = () => io.to([...SELLERS, 'admin', 'kitchen']).emit('floor.updated');

// How many are at a table, whether they're VIPs or regulars, and when they sat down.
function readParty(raw, table, fallbackArrival) {
  const guests = raw?.guests == null ? table.seats : Number(raw.guests);
  if (!Number.isInteger(guests) || guests < 1 || guests > 40) throw httpError(400, 'Enter how many guests (1–40)');
  const arrived = typeof raw?.arrivedAt === 'string' ? Date.parse(raw.arrivedAt) : NaN;
  const arrivedAt = Number.isFinite(arrived) && arrived <= Date.now() + 60_000 && arrived > Date.now() - 86_400_000
    ? new Date(arrived).toISOString()
    : fallbackArrival;
  return { guests, vip: raw?.vip ? 1 : 0, repeat: raw?.repeat ? 1 : 0, label: cleanText(raw?.label, 40), arrivedAt };
}

// Where the till wants an order served: { tableId, mode, guests, vip, repeat, label, arrivedAt }.
// mode 'join' (the default) adds it to the party already at the table; 'new' means that party has left.
function planSeat(choice, arrivedAt) {
  const table = findFloorTable.get(Number(choice?.tableId));
  if (!table) throw httpError(400, 'That table is no longer on the floor plan');
  return { table, open: openSeating(table.id), mode: choice.mode === 'new' ? 'new' : 'join', party: readParty(choice, table, arrivedAt) };
}

// Seats the party, or finds the one already there. Returns its seating id.
function applySeat(req, plan) {
  if (plan.open && plan.mode === 'join') return plan.open.id;
  if (plan.open) db.prepare('UPDATE seatings SET left_at = ? WHERE id = ?').run(new Date().toISOString(), plan.open.id);
  const { guests, vip, repeat, label, arrivedAt } = plan.party;
  return Number(db.prepare(
    'INSERT INTO seatings (table_id, guests, vip, repeat_customer, label, arrived_at, seated_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(plan.table.id, guests, vip, repeat, label, arrivedAt, req.staff?.name ?? ROLE_LABEL[req.role]).lastInsertRowid);
}

const partyText = (p) => `${p.guests} guest${p.guests === 1 ? '' : 's'}${p.vip ? ' (VIP)' : ''}`;

// "How was everything?" A 1–5 rating, a comment, or both. Null if neither was given.
function readFeedback(raw) {
  const rating = raw?.rating == null || raw.rating === '' ? null : Number(raw.rating);
  if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) throw httpError(400, 'Rating must be 1 to 5 stars');
  const comment = cleanText(raw?.comment, 500);
  return rating || comment ? { rating, comment } : null;
}

function saveFeedback(req, { rating, comment, seatingId = null, orderId = null }) {
  const now = new Date();
  return Number(db.prepare(
    `INSERT INTO feedback (at, business_date, seating_id, order_id, rating, comment, actor, actor_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(now.toISOString(), localDate(now), seatingId, orderId, rating, comment, req.role, req.staff?.name ?? null).lastInsertRowid);
}

app.use('/api/floor', requireRole(...SELLERS));
app.use('/api/seatings', requireRole(...SELLERS));
app.use('/api/feedback', requireRole(...SELLERS));

app.get('/api/floor', (req, res) => res.json(floorState()));

// Seat guests at a free table before they order.
app.post('/api/seatings', (req, res) => {
  const table = findFloorTable.get(Number(req.body?.tableId));
  if (!table) return res.status(404).json({ error: 'That table is no longer on the floor plan' });
  if (openSeating(table.id)) return res.status(409).json({ error: `${table.name} is taken. Mark those guests as left first.` });
  const party = readParty(req.body, table, new Date().toISOString());
  let id = 0;
  const { undo } = undoable(req, `Seated ${partyText(party)} at ${table.name}`, () => [['seatings', 'id = ?', id]], () => {
    id = applySeat(req, { table, open: null, mode: 'new', party });
  });
  announceFloor();
  res.status(201).json({ id, undo });
});

// Change the party (guests, VIP / repeat customer, name, arrival time) or move them to a free table.
app.patch('/api/seatings/:id', (req, res) => {
  const party = findOpenParty.get(Number(req.params.id));
  if (!party) return res.status(404).json({ error: 'These guests have already left' });
  const from = db.prepare('SELECT * FROM floor_tables WHERE id = ?').get(party.table_id);
  let to = from;
  if (req.body?.tableId != null && Number(req.body.tableId) !== party.table_id) {
    to = findFloorTable.get(Number(req.body.tableId));
    if (!to) return res.status(400).json({ error: 'That table is no longer on the floor plan' });
    if (openSeating(to.id)) return res.status(409).json({ error: `${to.name} is taken` });
  }
  const next = readParty({
    guests: party.guests, vip: party.vip, repeat: party.repeat_customer, label: party.label, arrivedAt: party.arrived_at, ...req.body,
  }, to, party.arrived_at);
  const text = to.id !== from.id ? `Moved the guests at ${from.name} to ${to.name}` : `Changed the party at ${from.name}`;
  const { undo } = undoable(req, text, () => [['seatings', 'id = ?', party.id]], () => {
    db.prepare('UPDATE seatings SET table_id = ?, guests = ?, vip = ?, repeat_customer = ?, label = ?, arrived_at = ? WHERE id = ?')
      .run(to.id, next.guests, next.vip, next.repeat, next.label, next.arrivedAt, party.id);
  });
  announceFloor();
  res.json({ ok: true, undo });
});

// The guests have left (they paid when they ordered). Records the exit time and, if given, how their visit was.
app.post('/api/seatings/:id/leave', (req, res) => {
  const party = findOpenParty.get(Number(req.params.id));
  if (!party) return res.status(404).json({ error: 'Already marked as left' });
  const table = db.prepare('SELECT * FROM floor_tables WHERE id = ?').get(party.table_id);
  const feedback = readFeedback(req.body);
  let feedbackId = 0;
  const { undo } = undoable(req, `${table.name}: guests left`,
    () => [['seatings', 'id = ?', party.id], ['feedback', 'id = ?', feedbackId]], () => {
      db.prepare('UPDATE seatings SET left_at = ? WHERE id = ?').run(new Date().toISOString(), party.id);
      if (feedback) feedbackId = saveFeedback(req, { ...feedback, seatingId: party.id });
    });
  announceFloor();
  if (feedback) io.to('admin').emit('feedback.updated');
  res.json({ ok: true, undo });
});

// A customer's comment on a receipt (take-out, or a table that already left).
app.post('/api/feedback', (req, res) => {
  const feedback = readFeedback(req.body);
  if (!feedback) return res.status(400).json({ error: 'Add a rating or a comment' });
  const order = req.body?.orderId ? db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(req.body.orderId)) : null;
  if (req.body?.orderId && !order) return res.status(404).json({ error: 'Receipt not found' });
  let id = 0;
  const { undo } = undoable(req, `Customer comment${order ? ` on #${receiptLabel(order)}` : ''}`, () => [['feedback', 'id = ?', id]], () => {
    id = saveFeedback(req, { ...feedback, orderId: order?.id ?? null, seatingId: order?.seating_id ?? null });
  });
  io.to('admin').emit('feedback.updated');
  res.status(201).json({ id, undo });
});

// ---------- Sales ----------

const findSellable = db.prepare("SELECT * FROM menu_items WHERE id = ? AND active = 1 AND status = 'approved'");
const insertOrderItem = () => db.prepare(
  `INSERT INTO order_items (order_id, menu_item_id, name, unit_price_cents, qty, sends_to_kitchen, addons, note, ready_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const SELLER_ROOMS = ['kitchen', 'admin', 'pos', 'barista'];

// POS or barista bar -> server: ring up a cash sale. Each line is { menuItemId, qty, addons: [add-on ids], note }.
// Optional: discount { id, ref, holder } and table { tableId, mode, guests, vip, repeat, label } for dine-in.
app.post('/api/orders', requireRole(...SELLERS), (req, res) => {
  const { clientId, items, createdAt, cashTenderedCents } = req.body ?? {};
  const station = stationOf(req, req.body?.station);
  if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 100) {
    return res.status(400).json({ error: 'clientId is required' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Order has no items' });
  }

  // A retry of an order we already saved: return it instead of charging twice.
  const existing = db.prepare('SELECT id FROM orders WHERE client_id = ?').get(clientId);
  if (existing) return res.json(loadOrder(existing.id));

  // The barista no longer takes money: the bar sends its orders to the cashier (POST /api/bar-orders).
  if (station === 'barista') {
    return res.status(400).json({ error: 'The bar sends its orders to the cashier, who takes the payment.' });
  }
  // From the bar: the cashier is confirming an order a barista sent.
  const bar = req.body?.barOrderId ? db.prepare('SELECT * FROM bar_orders WHERE id = ?').get(Number(req.body.barOrderId)) : null;
  if (req.body?.barOrderId && !bar) return res.status(404).json({ error: 'That bar order was not found' });
  if (bar && bar.status !== 'waiting') {
    return res.status(409).json({ error: `That bar order was already ${bar.status === 'confirmed' ? 'paid' : 'cancelled'}` });
  }

  // Prices come from the database, never from the client.
  const rungUpAt = saleTime(createdAt);
  const lines = readOrderLines(items, rungUpAt);

  // A cashier's own PIN confirms the sale, and the receipt is theirs.
  const cashier = orderPinsRequired() || req.body?.pin
    ? checkPin(req, req.body?.pin, 'pos', 'sale', bar ? `Bar order from ${bar.staff_name ?? 'the bar'}` : null)
    : null;
  const seller = cashier ?? req.staff;

  const discount = readDiscount(req.body?.discount);
  const { subtotal, discount: discountCents, tax, total } = totalsOf(lines.reduce((sum, l) => sum + l.unit * l.qty, 0), discount?.percent);
  let tendered = null;
  if (cashTenderedCents !== undefined && cashTenderedCents !== null) {
    if (!Number.isInteger(cashTenderedCents) || cashTenderedCents < 0) {
      return res.status(400).json({ error: 'Invalid cash amount' });
    }
    if (cashTenderedCents < total) return res.status(400).json({ error: 'Cash received is less than the total' });
    tendered = cashTenderedCents;
  }
  const kitchenStatus = lines.some((l) => l.menuItem.sends_to_kitchen) ? 'new' : 'none';
  // Dine-in. If the table was removed from the floor plan while this sale waited offline, it's rung up as take-out.
  let seat = null;
  if (req.body?.table) {
    try {
      seat = planSeat(req.body.table, rungUpAt);
    } catch (err) {
      if (err.status !== 400) throw err;
    }
  }

  let orderId = 0;
  let newParty = 0;
  const { result: order, undo } = undoable(req, (o) => `Sale #${o.receipt_label} (${money(o.total_cents)})`,
    () => [['orders', 'id = ?', orderId], ['seatings', 'id IN (?, ?)', seat?.open?.id ?? 0, newParty]], () => {
      const seatingId = seat ? applySeat(req, seat) : null;
      if (seat && seatingId !== seat.open?.id) newParty = seatingId;
      // Cashier receipts run 1001, 1002…; the barista bar has its own series, printed B-0001, B-0002…
      const { next } = db
        .prepare('SELECT COALESCE(MAX(receipt_no), ?) + 1 AS next FROM orders WHERE station = ?')
        .get(station === 'barista' ? 0 : 1000, station);
      orderId = Number(
        db
          .prepare(
            `INSERT INTO orders (client_id, station, receipt_no, created_at, payment_method, subtotal_cents, tax_cents,
               total_cents, kitchen_status, cash_tendered_cents, change_cents, staff_id, staff_name, seating_id,
               discount_id, discount_name, discount_percent, discount_cents, discount_ref, discount_holder)
             VALUES (?, ?, ?, ?, 'cash', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(clientId, station, next, rungUpAt, subtotal, tax, total, kitchenStatus, tendered,
            tendered === null ? null : tendered - total, seller?.id ?? null, seller?.name ?? null, seatingId,
            discount?.id ?? null, discount?.name ?? null, discount?.percent ?? null, discountCents, discount?.ref ?? null, discount?.holder ?? null)
          .lastInsertRowid
      );
      if (bar) {
        const taken = db.prepare(
          "UPDATE bar_orders SET status = 'confirmed', order_id = ?, closed_at = ?, closed_by = ? WHERE id = ? AND status = 'waiting'"
        ).run(orderId, new Date().toISOString(), seller?.name ?? ROLE_LABEL[req.role], bar.id);
        if (!taken.changes) throw httpError(409, 'That bar order was just paid or cancelled on another till');
        db.prepare("UPDATE orders SET sent_from = 'barista', sent_by_id = ?, sent_by_name = ?, bar_order_id = ? WHERE id = ?")
          .run(bar.staff_id, bar.staff_name, bar.id, orderId);
      }
      const insertItem = insertOrderItem();
      for (const l of lines) {
        insertItem.run(orderId, l.menuItem.id, l.menuItem.name, l.unit, l.qty, l.menuItem.sends_to_kitchen, JSON.stringify(l.addons), l.note, null);
      }
      return loadOrder(orderId);
    }, 'sale');

  if (cashier) logPin(req, cashier, 'sale', 'ok', order.id,
    `Receipt #${order.receipt_label} · ${money(order.total_cents)}${bar ? ` · bar order from ${bar.staff_name ?? 'the bar'}` : ''}`);
  if (bar) {
    logActivity({ role: req.role, staff: seller }, 'bar.confirmed',
      `Confirmed bar order from ${bar.staff_name ?? 'the bar'} as receipt #${order.receipt_label} (${money(order.total_cents)})`, order.id);
    announceBar();
  }
  io.to(SELLER_ROOMS).emit('order.created', order);
  if (seat) announceFloor();
  res.status(201).json({ ...order, undo });
});

// The lines of a new order, priced from the database: [{ menuItem, qty, addons, note, unit }].
function readOrderLines(items, at) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 60) throw httpError(400, 'Order has no items');
  return items.map((raw) => {
    const menuItem = findSellable.get(Number(raw?.menuItemId));
    if (!menuItem) throw httpError(400, `Item ${raw?.menuItemId} is not on the menu`);
    // A sale saved offline before the item ran out still goes through.
    if (menuItem.unavailable_since && at >= menuItem.unavailable_since) throw httpError(400, `${menuItem.name} is marked unavailable`);
    if (!Number.isInteger(raw.qty) || raw.qty < 1 || raw.qty > 99) throw httpError(400, `Invalid quantity for ${menuItem.name}`);
    return { menuItem, qty: raw.qty, ...readExtras(raw, menuItem) };
  });
}

// ---------- Bar orders: the barista sends, the cashier takes the money ----------

const parseJson = (text, fallback = null) => { try { return text ? JSON.parse(text) : fallback; } catch { return fallback; } };

// Today's bar orders, as the tills show them: waiting ones first, with item names and prices.
function barOrdersToday() {
  const rows = db.prepare(
    `SELECT b.*, o.station, o.receipt_no FROM bar_orders b LEFT JOIN orders o ON o.id = b.order_id
      WHERE b.business_date = ? ORDER BY (b.status = 'waiting') DESC, b.id DESC`
  ).all(localDate());
  return rows.map((b) => {
    const items = parseJson(b.items, []);
    return {
      id: b.id, created_at: b.created_at, staff_name: b.staff_name, customer: b.customer, status: b.status,
      total_cents: b.total_cents, closed_at: b.closed_at, closed_by: b.closed_by, cancel_reason: b.cancel_reason,
      order_id: b.order_id, receipt_label: b.receipt_no ? receiptLabel(b) : null,
      items, discount: parseJson(b.discount), table: parseJson(b.table_choice),
      lines: items.map((i) => {
        const m = db.prepare('SELECT name FROM menu_items WHERE id = ?').get(Number(i.menuItemId));
        const addons = (i.addons ?? []).map((id) => findAddon.get(Number(id))?.name).filter(Boolean);
        return { name: m?.name ?? 'Item', qty: i.qty, addons, note: i.note ?? null };
      }),
    };
  });
}
const announceBar = () => io.to(['pos', 'barista', 'admin']).emit('bar.updated');

app.get('/api/bar-orders', requireRole(...SELLERS), (req, res) => res.json(barOrdersToday()));

// Barista -> cashier: the barista's PIN sends the order. Nothing is charged or sent to the kitchen until
// the cashier confirms it.
app.post('/api/bar-orders', requireRole('barista'), (req, res) => {
  const { clientId, items } = req.body ?? {};
  if (typeof clientId !== 'string' || !clientId || clientId.length > 100) return res.status(400).json({ error: 'clientId is required' });
  const existing = db.prepare('SELECT id FROM bar_orders WHERE client_id = ?').get(clientId);
  if (existing) return res.json(barOrdersToday().find((b) => b.id === existing.id) ?? { id: existing.id });

  const now = new Date();
  const lines = readOrderLines(items, now.toISOString());
  const discount = readDiscount(req.body?.discount);
  if (req.body?.table) planSeat(req.body.table, now.toISOString()); // check the table now; the cashier seats them
  const barista = orderPinsRequired() || req.body?.pin ? checkPin(req, req.body?.pin, 'barista', 'bar-order') : null;
  const sender = barista ?? req.staff;
  const { total } = totalsOf(lines.reduce((sum, l) => sum + l.unit * l.qty, 0), discount?.percent);
  const clean = lines.map((l) => ({ menuItemId: l.menuItem.id, qty: l.qty, addons: l.addons.map((a) => a.id), note: l.note }));
  const id = Number(db.prepare(
    `INSERT INTO bar_orders (client_id, created_at, business_date, staff_id, staff_name, customer, items, discount, table_choice, total_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(clientId, now.toISOString(), localDate(now), sender?.id ?? null, sender?.name ?? null, cleanText(req.body?.customer, 40),
    JSON.stringify(clean), discount ? JSON.stringify({ id: discount.id, ref: discount.ref, holder: discount.holder }) : null,
    req.body?.table ? JSON.stringify(req.body.table) : null, total).lastInsertRowid);

  const summary = lines.map((l) => `${l.qty}× ${l.menuItem.name}`).join(', ');
  if (barista) logPin(req, barista, 'bar-order', 'ok', null, `Sent to the cashier: ${summary} (${money(total)})`);
  logActivity({ role: req.role, staff: sender }, 'bar.sent', `Sent a bar order to the cashier: ${summary} (${money(total)})`);
  announceBar();
  res.status(201).json(barOrdersToday().find((b) => b.id === id));
});

// Cancel a waiting bar order: the barista who made a mistake, or the cashier when the customer doesn't pay.
// Each needs their own PIN.
app.post('/api/bar-orders/:id/cancel', requireRole(...SELLERS), (req, res) => {
  const bar = db.prepare('SELECT * FROM bar_orders WHERE id = ?').get(Number(req.params.id));
  if (!bar) return res.status(404).json({ error: 'That bar order was not found' });
  if (bar.status !== 'waiting') return res.status(409).json({ error: `That bar order was already ${bar.status === 'confirmed' ? 'paid' : 'cancelled'}` });
  const atBar = stationOf(req, req.body?.station) === 'barista';
  const action = atBar ? 'bar-cancel' : 'bar-reject';
  const who = orderPinsRequired() || req.body?.pin ? checkPin(req, req.body?.pin, atBar ? 'barista' : 'pos', action) : null;
  const by = who ?? req.staff;
  const reason = cleanText(req.body?.reason, 120);
  const done = db.prepare(
    "UPDATE bar_orders SET status = 'cancelled', closed_at = ?, closed_by = ?, cancel_reason = ? WHERE id = ? AND status = 'waiting'"
  ).run(new Date().toISOString(), by?.name ?? ROLE_LABEL[req.role], reason, bar.id);
  if (!done.changes) return res.status(409).json({ error: 'That bar order was just paid or cancelled on another till' });
  const text = `${atBar ? 'Cancelled' : 'Rejected'} the bar order from ${bar.staff_name ?? 'the bar'} (${money(bar.total_cents)})${reason ? `: ${reason}` : ''}`;
  if (who) logPin(req, who, action, 'ok', null, text);
  logActivity({ role: req.role, staff: by }, atBar ? 'bar.cancelled' : 'bar.rejected', text);
  announceBar();
  res.json({ ok: true });
});

// Cashiers and baristas may change or void today's receipts from their own till; the owner may change any.
function changeProblem(order, req) {
  if (!order) return [404, 'Receipt not found'];
  if (order.status === 'voided') return [409, `Receipt #${order.receipt_label} is already voided`];
  if (req.role !== 'admin' && order.station !== stationOf(req)) {
    return [403, `Receipt #${order.receipt_label} belongs to the ${order.station === 'barista' ? 'barista bar' : 'cashier'}. Change it there.`];
  }
  const [from, to] = dayRange();
  if (req.role !== 'admin' && !(order.created_at >= from && order.created_at < to)) {
    return [403, "Only today's receipts can be changed here. Ask the owner."];
  }
  return null;
}

// "Café Latte (Extra shot, Oat milk)" for the activity log.
const describeLine = (l) => (l.addons.length ? `${l.name} (${l.addons.map((a) => a.name).join(', ')})` : l.name);
const sameAddons = (addons, ids) => ids === undefined || same(addons.map((a) => a.id), [...ids].map(Number).sort((a, b) => a - b));

// POS -> server: the customer changed their mind. Replaces the receipt's lines.
// Each line is { id (the receipt line it was, if any), menuItemId, qty, addons, note }. Lines already on the receipt
// keep the price they were sold at; new lines, and lines whose add-ons changed, use today's prices.
// discount: { id, ref, holder } to set one, null to remove it, left out to keep the receipt's discount.
app.patch('/api/orders/:id', requireRole(...SELLERS), (req, res) => {
  const order = loadOrder(Number(req.params.id));
  const problem = changeProblem(order, req);
  if (problem) return res.status(problem[0]).json({ error: problem[1] });

  const { items } = req.body ?? {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'A receipt needs at least one item. Use Void to cancel the whole receipt.' });
  }

  const before = new Map(order.items.map((i) => [i.id, i]));
  const lines = [];
  for (const raw of items) {
    if (!Number.isInteger(raw?.qty) || raw.qty < 1 || raw.qty > 99) return res.status(400).json({ error: 'Invalid quantity' });
    const prev = before.get(Number(raw.id));
    if (prev && sameAddons(prev.addons, raw.addons) && !lines.some((l) => l.id === prev.id)) {
      lines.push({ ...prev, qty: raw.qty, note: cleanText(raw.note, 80) });
      continue;
    }
    const menuItem = findSellable.get(Number(raw.menuItemId));
    if (!menuItem) return res.status(400).json({ error: `Item ${raw.menuItemId} is not on the menu` });
    if (menuItem.unavailable_since && !order.items.some((i) => i.menu_item_id === menuItem.id)) {
      return res.status(400).json({ error: `${menuItem.name} is marked unavailable` });
    }
    const { addons, note, unit } = readExtras(raw, menuItem, { strict: true });
    lines.push({ id: null, menu_item_id: menuItem.id, name: menuItem.name, unit_price_cents: unit, addons, note,
      sends_to_kitchen: menuItem.sends_to_kitchen, qty: raw.qty, ready_at: null });
  }

  const discount = req.body.discount === undefined
    ? (order.discount_name ? { id: order.discount_id, name: order.discount_name, percent: order.discount_percent, ref: order.discount_ref, holder: order.discount_holder } : null)
    : readDiscount(req.body.discount);

  // "+1 Fries, −1 Iced Tea" for the activity log.
  const tally = (ls) => ls.reduce((m, l) => m.set(describeLine(l), (m.get(describeLine(l)) ?? 0) + l.qty), new Map());
  const was = tally(order.items);
  const now = tally(lines);
  const changes = [];
  for (const name of new Set([...was.keys(), ...now.keys()])) {
    const diff = (now.get(name) ?? 0) - (was.get(name) ?? 0);
    if (diff) changes.push(`${diff > 0 ? '+' : '−'}${Math.abs(diff)} ${name}`);
  }
  for (const l of lines) {
    if (l.id && (before.get(l.id).note ?? null) !== l.note) changes.push(l.note ? `note on ${l.name}: "${l.note}"` : `note removed from ${l.name}`);
  }
  if ((discount?.name ?? null) !== order.discount_name || (discount && (discount.ref !== order.discount_ref || discount.holder !== order.discount_holder))) {
    changes.push(discount ? `discount ${discount.name}` : `removed the ${order.discount_name} discount`);
  }
  if (changes.length === 0) return res.status(400).json({ error: 'Nothing was changed' });

  const { subtotal, discount: discountCents, tax, total } = totalsOf(lines.reduce((sum, l) => sum + l.unit_price_cents * l.qty, 0), discount?.percent);

  // Keep the kitchen in step: more to cook reopens a finished ticket (and that line),
  // and a ticket with no kitchen items left disappears.
  const more = (l) => l.sends_to_kitchen && (l.id === null || l.qty > before.get(l.id).qty);
  const hasKitchenItems = lines.some((l) => l.sends_to_kitchen);
  const moreForKitchen = lines.some(more);
  let kitchenStatus = order.kitchen_status;
  if (!hasKitchenItems && ['new', 'preparing', 'none'].includes(kitchenStatus)) kitchenStatus = 'none';
  else if (hasKitchenItems && kitchenStatus === 'none') kitchenStatus = 'new';
  else if (moreForKitchen && kitchenStatus === 'ready') kitchenStatus = 'new';
  const reopened = kitchenStatus === 'new' && order.kitchen_status !== 'new';

  const { result: updated, undo } = undoable(req, `Edited receipt #${order.receipt_label}`,
    () => [['orders', 'id = ?', order.id], ['order_items', 'order_id = ?', order.id]], () => {
      const keep = new Set(lines.filter((l) => l.id).map((l) => l.id));
      for (const i of order.items) if (!keep.has(i.id)) db.prepare('DELETE FROM order_items WHERE id = ?').run(i.id);
      const insertItem = insertOrderItem();
      for (const l of lines) {
        const readyAt = more(l) ? null : l.ready_at;
        if (l.id) db.prepare('UPDATE order_items SET qty = ?, note = ?, ready_at = ? WHERE id = ?').run(l.qty, l.note, readyAt, l.id);
        else insertItem.run(order.id, l.menu_item_id, l.name, l.unit_price_cents, l.qty, l.sends_to_kitchen, JSON.stringify(l.addons), l.note, null);
      }
      db.prepare(
        `UPDATE orders SET subtotal_cents = ?, tax_cents = ?, total_cents = ?, kitchen_status = ?,
           kitchen_started_at = CASE WHEN ? THEN NULL ELSE kitchen_started_at END,
           kitchen_ready_at   = CASE WHEN ? THEN NULL ELSE kitchen_ready_at END,
           discount_id = ?, discount_name = ?, discount_percent = ?, discount_cents = ?, discount_ref = ?, discount_holder = ?,
           edited_at = ?, edit_count = edit_count + 1
         WHERE id = ?`
      ).run(subtotal, tax, total, kitchenStatus, reopened ? 1 : 0, reopened ? 1 : 0,
        discount?.id ?? null, discount?.name ?? null, discount?.percent ?? null, discountCents, discount?.ref ?? null, discount?.holder ?? null,
        new Date().toISOString(), order.id);
      logActivity(req, 'order.edited',
        `Edited receipt #${order.receipt_label}: ${changes.join(', ')} (${money(order.total_cents)} → ${money(total)})`, order.id);
      return loadOrder(order.id);
    });

  io.to(SELLER_ROOMS).emit('order.updated', updated);
  if (updated.seating_id) announceFloor();
  res.json({ order: updated, differenceCents: total - order.total_cents, undo });
});

function voidOrder(req, order, reason) {
  const kitchenStatus = ['new', 'preparing'].includes(order.kitchen_status) ? 'cancelled' : order.kitchen_status;
  db.prepare(
    `UPDATE orders SET status = 'voided', void_reason = ?, voided_at = ?, voided_by = ?, kitchen_status = ? WHERE id = ?`
  ).run(reason, new Date().toISOString(), req.role, kitchenStatus, order.id);
  logActivity(req, 'order.voided', `Voided receipt #${order.receipt_label} (${money(order.total_cents)}): ${reason}`, order.id);
}

// POS -> server: cancel a whole receipt. It stays on record, marked voided, and no longer counts as a sale.
app.post('/api/orders/:id/void', requireRole(...SELLERS), (req, res) => {
  const order = loadOrder(Number(req.params.id));
  const problem = changeProblem(order, req);
  if (problem) return res.status(problem[0]).json({ error: problem[1] });

  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 200) return res.status(400).json({ error: 'Give a reason for voiding (up to 200 characters)' });

  const { result: updated, undo } = undoable(req, `Voided receipt #${order.receipt_label}`, () => [['orders', 'id = ?', order.id]], () => {
    voidOrder(req, order, reason);
    return loadOrder(order.id);
  });
  io.to(SELLER_ROOMS).emit('order.updated', updated);
  if (updated.seating_id) announceFloor();
  res.json({ ...updated, undo });
});

// POS -> server: put a paid order at a table after the sale, move it, or make it take-out (tableId null).
app.post('/api/orders/:id/seat', requireRole(...SELLERS), (req, res) => {
  const order = loadOrder(Number(req.params.id));
  const problem = changeProblem(order, req);
  if (problem) return res.status(problem[0]).json({ error: problem[1] });
  const plan = req.body?.tableId == null ? null : planSeat(req.body, order.created_at);
  if (plan ? plan.mode === 'join' && plan.open?.id === order.seating_id : !order.seating_id) return res.json({ order, undo: null });

  let newParty = 0;
  const { result: updated, undo } = undoable(req, `Receipt #${order.receipt_label} → ${plan ? plan.table.name : 'take-out'}`,
    () => [['orders', 'id = ?', order.id], ['seatings', 'id IN (?, ?)', plan?.open?.id ?? 0, newParty]], () => {
      const seatingId = plan ? applySeat(req, plan) : null;
      if (plan && seatingId !== plan.open?.id) newParty = seatingId;
      db.prepare('UPDATE orders SET seating_id = ? WHERE id = ?').run(seatingId, order.id);
      return loadOrder(order.id);
    });
  io.to(SELLER_ROOMS).emit('order.updated', updated);
  announceFloor();
  res.json({ order: updated, undo });
});

// ---------- Cashier and barista: today only, their own till ----------

app.get('/api/pos/today', (req, res) => res.json(dayReport(localDate(), stationOf(req, req.query.station))));

// ---------- Kitchen ----------

// Kitchen display: every ticket not yet marked ready, first come first served. Sales saved offline keep the
// time they were rung up, so they take their place in the queue.
app.get('/api/kitchen/tickets', (req, res) => {
  const open = db
    .prepare("SELECT * FROM orders WHERE kitchen_status IN ('new', 'preparing') AND status = 'paid' ORDER BY created_at, id")
    .all();
  res.json(attachItems(open));
});

// Ticket changes go to the tills too, so the cashier sees when an order is ready to serve.
function announceTicket(order) {
  io.to(SELLER_ROOMS).emit('ticket.updated', order);
  if (order.seating_id) announceFloor();
}

// Kitchen -> server: move a ticket along (new -> preparing -> ready). Ready marks every line ready.
app.patch('/api/orders/:id/kitchen', requireRole('kitchen'), (req, res) => {
  const { status } = req.body ?? {};
  const order = loadOrder(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const now = new Date().toISOString();
  let apply;
  if (status === 'preparing' && order.kitchen_status === 'new') {
    apply = () => db.prepare("UPDATE orders SET kitchen_status = 'preparing', kitchen_started_at = ? WHERE id = ?").run(now, order.id);
  } else if (status === 'ready' && ['new', 'preparing'].includes(order.kitchen_status)) {
    apply = () => {
      db.prepare(
        "UPDATE orders SET kitchen_status = 'ready', kitchen_started_at = COALESCE(kitchen_started_at, ?), kitchen_ready_at = ? WHERE id = ?"
      ).run(now, now, order.id);
      db.prepare('UPDATE order_items SET ready_at = ? WHERE order_id = ? AND sends_to_kitchen = 1 AND ready_at IS NULL').run(now, order.id);
    };
  } else {
    return res.status(409).json({ error: `Cannot move ticket from ${order.kitchen_status} to ${status}` });
  }

  const { result: updated, undo } = undoable(req, `#${order.receipt_label} ${status === 'ready' ? 'marked ready' : 'started'}`,
    () => [['orders', 'id = ?', order.id], ['order_items', 'order_id = ?', order.id]], () => {
      apply();
      return loadOrder(order.id);
    });
  announceTicket(updated);
  res.json({ ...updated, undo });
});

// Kitchen -> server: one line of a ticket is ready (or not after all). When the last line is ready, so is the ticket.
app.patch('/api/orders/:id/items/:itemId/ready', requireRole('kitchen'), (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order || order.status !== 'paid') return res.status(404).json({ error: 'Order not found' });
  const item = order.items.find((i) => i.id === Number(req.params.itemId) && i.sends_to_kitchen);
  if (!item) return res.status(404).json({ error: 'That item is no longer on the ticket' });
  const ready = req.body?.ready !== false;
  if (ready === !!item.ready_at) return res.json({ ...order, undo: null });

  const { result: updated, undo } = undoable(req, `#${order.receipt_label}: ${item.qty}× ${item.name} ${ready ? 'ready' : 'not ready'}`,
    () => [['orders', 'id = ?', order.id], ['order_items', 'order_id = ?', order.id]], () => {
      const now = new Date().toISOString();
      db.prepare('UPDATE order_items SET ready_at = ? WHERE id = ?').run(ready ? now : null, item.id);
      const { left } = db.prepare('SELECT COUNT(*) AS left FROM order_items WHERE order_id = ? AND sends_to_kitchen = 1 AND ready_at IS NULL').get(order.id);
      if (ready && left === 0 && ['new', 'preparing'].includes(order.kitchen_status)) {
        db.prepare("UPDATE orders SET kitchen_status = 'ready', kitchen_started_at = COALESCE(kitchen_started_at, ?), kitchen_ready_at = ? WHERE id = ?")
          .run(now, now, order.id);
      } else if (ready && order.kitchen_status === 'new') {
        db.prepare("UPDATE orders SET kitchen_status = 'preparing', kitchen_started_at = ? WHERE id = ?").run(now, order.id);
      } else if (!ready && order.kitchen_status === 'ready') {
        db.prepare("UPDATE orders SET kitchen_status = 'preparing', kitchen_ready_at = NULL WHERE id = ?").run(order.id);
      }
      return loadOrder(order.id);
    });
  announceTicket(updated);
  res.json({ ...updated, undo });
});

// ---------- Admin: every day ----------

// One day's sales, receipts and activity log. Defaults to today.
app.get('/api/admin/day', (req, res) => {
  const date = req.query.date ?? localDate();
  if (!isDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  const logs = db.prepare('SELECT * FROM activity_log WHERE business_date = ? ORDER BY id DESC').all(date);
  const [from, to] = dayRange(date);
  res.json({
    ...dayReport(date), logs,
    service: serviceStats(from, to), parties: partiesBetween(from, to), feedback: feedbackBetween(from, to), staff: staffStats(from, to),
  });
});

const average = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const oneDecimal = (n) => (n === null ? null : Math.round(n * 10) / 10);
const minutesBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 60_000;

// Key performance indicators for table service between two UTC instants: guests, how long they stayed,
// how fast the kitchen was, spend per guest, ratings and discounts.
function serviceStats(from, to) {
  const parties = db.prepare('SELECT * FROM seatings WHERE arrived_at >= ? AND arrived_at < ?').all(from, to);
  const guests = parties.reduce((n, p) => n + p.guests, 0);
  const stays = parties.filter((p) => p.left_at).map((p) => minutesBetween(p.arrived_at, p.left_at)).filter((m) => m >= 0);
  const orders = db
    .prepare("SELECT seating_id, total_cents, discount_cents, created_at, kitchen_ready_at FROM orders WHERE status = 'paid' AND created_at >= ? AND created_at < ?")
    .all(from, to);
  const dineIn = orders.filter((o) => o.seating_id);
  const kitchen = orders.filter((o) => o.kitchen_ready_at).map((o) => minutesBetween(o.created_at, o.kitchen_ready_at)).filter((m) => m >= 0);
  const feedback = db.prepare('SELECT rating FROM feedback WHERE at >= ? AND at < ?').all(from, to);
  const ratings = feedback.filter((f) => f.rating).map((f) => f.rating);
  const discounted = orders.filter((o) => o.discount_cents > 0);
  return {
    parties: parties.length,
    guests,
    vip_parties: parties.filter((p) => p.vip).length,
    repeat_parties: parties.filter((p) => p.repeat_customer).length,
    avg_stay_minutes: stays.length ? Math.round(average(stays)) : null,
    avg_kitchen_minutes: oneDecimal(average(kitchen)),
    kitchen_tickets: kitchen.length,
    dine_in_receipts: dineIn.length,
    takeout_receipts: orders.length - dineIn.length,
    per_guest_cents: guests ? Math.round(dineIn.reduce((n, o) => n + o.total_cents, 0) / guests) : null,
    feedback_count: feedback.length,
    avg_rating: oneDecimal(average(ratings)),
    discount_count: discounted.length,
    discount_cents: discounted.reduce((n, o) => n + o.discount_cents, 0),
  };
}

// Every party seated in the period: table, guests, arrival, order and exit times, what they spent and said.
function partiesBetween(from, to) {
  const parties = db.prepare(
    `SELECT s.*, t.name AS table_name FROM seatings s LEFT JOIN floor_tables t ON t.id = s.table_id
      WHERE s.arrived_at >= ? AND s.arrived_at < ? ORDER BY s.arrived_at`
  ).all(from, to);
  const ordersOf = db.prepare('SELECT id, station, receipt_no, created_at, total_cents, status FROM orders WHERE seating_id = ? ORDER BY created_at');
  const feedbackOf = db.prepare('SELECT rating, comment FROM feedback WHERE seating_id = ? ORDER BY id');
  return parties.map((p) => {
    const orders = ordersOf.all(p.id).map((o) => ({ ...o, receipt_label: receiptLabel(o) }));
    const paid = orders.filter((o) => o.status === 'paid');
    return {
      ...p, orders, feedback: feedbackOf.all(p.id),
      spent_cents: paid.reduce((n, o) => n + o.total_cents, 0),
      first_order_at: paid[0]?.created_at ?? null,
      last_order_at: paid.at(-1)?.created_at ?? null,
    };
  });
}

function feedbackBetween(from, to) {
  return db.prepare(
    `SELECT f.*, t.name AS table_name, o.station, o.receipt_no FROM feedback f
       LEFT JOIN seatings s ON s.id = f.seating_id LEFT JOIN floor_tables t ON t.id = s.table_id
       LEFT JOIN orders o ON o.id = f.order_id
      WHERE f.at >= ? AND f.at < ? ORDER BY f.id DESC`
  ).all(from, to).map((f) => ({ ...f, receipt_label: f.receipt_no ? receiptLabel(f) : null }));
}

// Each person's sales, voids and edits (staff on a shared PIN are grouped by till).
function staffStats(from, to) {
  return db.prepare(
    `SELECT COALESCE(staff_name, CASE station WHEN 'barista' THEN 'Barista (shared PIN)' ELSE 'Cashier (shared PIN)' END) AS name,
            COALESCE(SUM(status = 'paid'), 0) AS receipts,
            COALESCE(SUM(CASE WHEN status = 'paid' THEN total_cents END), 0) AS gross_cents,
            COALESCE(SUM(status = 'voided'), 0) AS voids,
            COALESCE(SUM(edit_count > 0), 0) AS edited,
            COALESCE(SUM(CASE WHEN status = 'paid' THEN discount_cents END), 0) AS discount_cents
       FROM orders WHERE created_at >= ? AND created_at < ?
      GROUP BY name ORDER BY gross_cents DESC`
  ).all(from, to);
}

// Daily performance for the last N days (default 30), newest first. Quiet days are left out.
app.get('/api/admin/history', (req, res) => {
  const days = Math.min(Math.max(Number.parseInt(req.query.days, 10) || 30, 1), 366);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));

  const byDate = new Map();
  for (let i = 0; i < days; i++) {
    const date = localDate(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
    byDate.set(date, { date, order_count: 0, gross_cents: 0, void_count: 0, void_cents: 0, edited_count: 0 });
  }
  const orders = db
    .prepare('SELECT created_at, status, total_cents, edit_count FROM orders WHERE created_at >= ?')
    .all(start.toISOString());
  for (const o of orders) {
    const row = byDate.get(localDate(new Date(o.created_at)));
    if (!row) continue;
    if (o.status === 'paid') {
      row.order_count++;
      row.gross_cents += o.total_cents;
    } else {
      row.void_count++;
      row.void_cents += o.total_cents;
    }
    if (o.edit_count > 0) row.edited_count++;
  }
  const today = localDate();
  res.json(
    [...byDate.values()].reverse().filter((r) => r.date === today || r.order_count || r.void_count)
  );
});

// The week (Monday to Sunday), month or year that contains `date`, plus the one before it.
function periodRange(unit, date) {
  const [y, m, d] = date.split('-').map(Number);
  if (unit === 'week') {
    const monday = d - ((new Date(y, m - 1, d).getDay() + 6) % 7);
    return { start: new Date(y, m - 1, monday), end: new Date(y, m - 1, monday + 7), prevStart: new Date(y, m - 1, monday - 7) };
  }
  if (unit === 'month') return { start: new Date(y, m - 1, 1), end: new Date(y, m, 1), prevStart: new Date(y, m - 2, 1) };
  return { start: new Date(y, 0, 1), end: new Date(y + 1, 0, 1), prevStart: new Date(y - 1, 0, 1) };
}

const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const daysBetween = (a, b) => Math.round((b - a) / 86_400_000);

// ----- Seasonal events -----

const hiddenEvents = () => new Set(JSON.parse(getSetting('hidden_events', '[]')));

// Built-in and owner-added events that touch the dates from..to (inclusive, YYYY-MM-DD).
function eventsBetween(from, to, { includeHidden = false } = {}) {
  const hidden = hiddenEvents();
  const list = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
    for (const e of builtInEvents(y)) list.push({ ...e, hidden: hidden.has(e.key) });
  }
  for (const e of db.prepare('SELECT * FROM events WHERE start_date <= ? AND end_date >= ?').all(to, from)) {
    list.push({ key: `custom:${e.name.toLowerCase()}`, name: e.name, kind: e.kind, start: e.start_date, end: e.end_date, note: e.note, custom_id: e.id, hidden: false });
  }
  return list.filter((e) => e.start <= to && e.end >= from && (includeHidden || !e.hidden));
}

const parseDay = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};

function datesOf(start, end) {
  const out = [];
  const [y, m, d] = start.split('-').map(Number);
  for (let i = 0; ; i++) {
    const date = localDate(new Date(y, m - 1, d + i));
    if (date > end) return out;
    out.push(date);
  }
}

// Paid sales per local day between two local dates. Grouped by UTC hour in SQL first, which
// keeps it quick over a couple of years of receipts.
function dailySales(from, to) {
  const [startIso] = dayRange(from);
  const [, endIso] = dayRange(to);
  const byDay = new Map();
  const rows = db
    .prepare(
      `SELECT substr(created_at, 1, 13) AS hour, SUM(total_cents) AS gross_cents, COUNT(*) AS order_count
         FROM orders WHERE status = 'paid' AND created_at >= ? AND created_at < ? GROUP BY hour`
    )
    .all(startIso, endIso);
  for (const r of rows) {
    const day = localDate(new Date(`${r.hour}:00:00Z`));
    const cur = byDay.get(day) ?? { gross_cents: 0, order_count: 0 };
    cur.gross_cents += r.gross_cents;
    cur.order_count += r.order_count;
    byDay.set(day, cur);
  }
  return byDay;
}

// How each event in the period sold: per day during the event, against the 28 normal days
// before it, and against the same event last year.
function eventPerformance(periodStart, periodEnd) {
  const today = localDate();
  const events = eventsBetween(periodStart, periodEnd, { includeHidden: true });
  if (!events.length) return [];
  const firstSale = db.prepare("SELECT MIN(created_at) AS at FROM orders WHERE status = 'paid'").get().at;
  const opened = firstSale ? localDate(new Date(firstSale)) : null;

  const lastYearOf = (e) => {
    const y = Number(e.start.slice(0, 4)) - 1;
    if (e.custom_id) {
      return db.prepare('SELECT start_date AS start, end_date AS end FROM events WHERE lower(name) = lower(?) AND start_date LIKE ?')
        .get(e.name, `${y}-%`) ?? null;
    }
    return builtInEvents(y).find((p) => p.key === e.key) ?? null;
  };
  const earliest = events.reduce((min, e) => {
    const ly = lastYearOf(e);
    const candidates = [e.start, ly?.start].filter(Boolean);
    return candidates.reduce((a, b) => (b < a ? b : a), min);
  }, periodStart);
  const from = localDate(addDays(parseDay(earliest), -90));
  const sales = dailySales(from, periodEnd > today ? today : periodEnd);
  // Days inside any event aren't "normal" days.
  const eventDays = new Set(eventsBetween(from, periodEnd).flatMap((e) => datesOf(e.start, e.end)));

  const measure = (start, end) => {
    const days = datesOf(start, end).filter((d) => d <= today && opened && d >= opened);
    if (!days.length) return null;
    const gross = days.reduce((n, d) => n + (sales.get(d)?.gross_cents ?? 0), 0);
    const orders = days.reduce((n, d) => n + (sales.get(d)?.order_count ?? 0), 0);
    return { start, end, days: days.length, gross_cents: gross, order_count: orders, per_day_cents: Math.round(gross / days.length) };
  };

  return events.map((e) => {
    const during = measure(e.start, e.end);
    let baseline = null;
    if (during) {
      // The 28 most recent normal days before it, looking back up to 90 days (a fiesta day
      // straight after a month-long festival still gets a fair comparison).
      const before = datesOf(localDate(addDays(parseDay(e.start), -90)), e.start)
        .filter((d) => d < e.start && !eventDays.has(d) && opened && d >= opened)
        .slice(-28);
      if (before.length >= 7) baseline = Math.round(before.reduce((n, d) => n + (sales.get(d)?.gross_cents ?? 0), 0) / before.length);
    }
    const ly = lastYearOf(e);
    const lastYear = ly ? measure(ly.start, ly.end) : null;
    return {
      ...e,
      status: e.start > today ? 'upcoming' : e.end >= today ? 'ongoing' : 'past',
      during,
      baseline_per_day_cents: baseline,
      lift_pct: during && baseline ? Math.round(((during.per_day_cents - baseline) / baseline) * 100) : null,
      last_year: lastYear,
    };
  });
}

// Sales for a week, month or year: one bar per day (or per month for a year), totals,
// a fair comparison with the period before, and what sold best.
app.get('/api/admin/period', (req, res) => {
  const unit = req.query.unit ?? 'month';
  if (!['week', 'month', 'year'].includes(unit)) return res.status(400).json({ error: 'unit must be week, month or year' });
  const date = req.query.date ?? localDate();
  if (!isDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });

  const { start, end, prevStart } = periodRange(unit, date);
  const today = localDate();
  const tomorrow = addDays(new Date(), 1);
  tomorrow.setHours(0, 0, 0, 0);
  const isCurrent = start < tomorrow && tomorrow <= end;
  // Days that have happened so far. A period still under way is compared with the same
  // number of days at the start of the previous one, not the whole of it.
  const totalDays = daysBetween(start, end);
  const elapsedDays = start >= tomorrow ? 0 : isCurrent ? daysBetween(start, tomorrow) : totalDays;
  const prevEnd = isCurrent ? new Date(Math.min(addDays(prevStart, elapsedDays), start)) : start;

  const buckets = new Map();
  if (unit === 'year') {
    for (let i = 0; i < 12; i++) {
      const key = `${start.getFullYear()}-${String(i + 1).padStart(2, '0')}`;
      buckets.set(key, { key, future: key > today.slice(0, 7) });
    }
  } else {
    for (let d = start; d < end; d = addDays(d, 1)) {
      const key = localDate(d);
      buckets.set(key, { key, future: key > today });
    }
  }
  for (const b of buckets.values()) Object.assign(b, { order_count: 0, gross_cents: 0, void_count: 0, void_cents: 0 });

  const summary = { order_count: 0, gross_cents: 0, void_count: 0, void_cents: 0, edited_count: 0, trading_days: 0 };
  const hours = Array.from({ length: 24 }, () => ({ order_count: 0, gross_cents: 0 }));
  const salesByDay = new Map();
  const receiptsByDay = new Map();
  const orders = db
    .prepare('SELECT created_at, status, total_cents, edit_count FROM orders WHERE created_at >= ? AND created_at < ?')
    .all(start.toISOString(), end.toISOString());
  for (const o of orders) {
    const at = new Date(o.created_at);
    const day = localDate(at);
    const bucket = buckets.get(unit === 'year' ? day.slice(0, 7) : day);
    if (o.status === 'paid') {
      bucket.order_count++;
      bucket.gross_cents += o.total_cents;
      summary.order_count++;
      summary.gross_cents += o.total_cents;
      hours[at.getHours()].order_count++;
      hours[at.getHours()].gross_cents += o.total_cents;
      salesByDay.set(day, (salesByDay.get(day) ?? 0) + o.total_cents);
      receiptsByDay.set(day, (receiptsByDay.get(day) ?? 0) + 1);
    } else {
      bucket.void_count++;
      bucket.void_cents += o.total_cents;
      summary.void_count++;
      summary.void_cents += o.total_cents;
    }
    if (o.edit_count > 0) summary.edited_count++;
  }
  summary.trading_days = salesByDay.size;

  // Average sales per weekday (0 = Sunday), over the days that have happened.
  const weekdays = Array.from({ length: 7 }, (_, weekday) => ({ weekday, days: 0, gross_cents: 0 }));
  for (let d = start, i = 0; i < elapsedDays; d = addDays(d, 1), i++) {
    weekdays[d.getDay()].days++;
    weekdays[d.getDay()].gross_cents += salesByDay.get(localDate(d)) ?? 0;
  }

  const previous = db
    .prepare(
      `SELECT COALESCE(SUM(status = 'paid'), 0)                                 AS order_count,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN total_cents END), 0) AS gross_cents
         FROM orders WHERE created_at >= ? AND created_at < ?`
    )
    .get(prevStart.toISOString(), prevEnd.toISOString());

  const range = [start.toISOString(), end.toISOString()];
  const topItems = db
    .prepare(
      `SELECT MAX(oi.name) AS name, SUM(oi.qty) AS qty, SUM(oi.qty * oi.unit_price_cents) AS revenue_cents
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.created_at >= ? AND o.created_at < ? AND o.status = 'paid'
        GROUP BY oi.menu_item_id
        ORDER BY revenue_cents DESC, qty DESC
        LIMIT 8`
    )
    .all(...range);
  const categories = db
    .prepare(
      `SELECT m.category, SUM(oi.qty) AS qty, SUM(oi.qty * oi.unit_price_cents) AS revenue_cents
         FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN menu_items m ON m.id = oi.menu_item_id
        WHERE o.created_at >= ? AND o.created_at < ? AND o.status = 'paid'
        GROUP BY m.category
        ORDER BY revenue_cents DESC`
    )
    .all(...range);

  res.json({
    unit,
    start: localDate(start),
    end: localDate(addDays(end, -1)),
    isCurrent,
    elapsedDays,
    totalDays,
    buckets: [...buckets.values()],
    summary,
    previous: { ...previous, start: localDate(prevStart), end: localDate(addDays(prevEnd, -1)), partial: isCurrent },
    hours,
    weekdays,
    topItems,
    categories,
    events: eventPerformance(localDate(start), localDate(addDays(end, -1))),
    // Every day of the period, for the full-year calendar (?daily=1).
    days: req.query.daily ? datesOf(localDate(start), localDate(addDays(end, -1))).map((key) => ({
      key, future: key > today, gross_cents: salesByDay.get(key) ?? 0, order_count: receiptsByDay.get(key) ?? 0,
    })) : undefined,
    payday: paydayStats(salesByDay, start, elapsedDays),
    service: serviceStats(start.toISOString(), end.toISOString()),
  });
});

// Filipinos are paid on the 15th and the last day of the month; spending jumps that day and the next.
function paydayStats(salesByDay, start, elapsedDays) {
  const pay = { days: 0, gross_cents: 0 }, other = { days: 0, gross_cents: 0 };
  for (let i = 0; i < elapsedDays; i++) {
    const d = addDays(start, i);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    const isPay = [15, 16, lastDay, 1].includes(d.getDate());
    const bucket = isPay ? pay : other;
    bucket.days++;
    bucket.gross_cents += salesByDay.get(localDate(d)) ?? 0;
  }
  return {
    payday_per_day_cents: pay.days ? Math.round(pay.gross_cents / pay.days) : null,
    other_per_day_cents: other.days ? Math.round(other.gross_cents / other.days) : null,
    payday_days: pay.days,
  };
}

// Owner: add an event of their own, or hide / show a built-in one.
app.post('/api/admin/events', (req, res) => {
  const { name, start, end, kind, note } = req.body ?? {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) return res.status(400).json({ error: 'Name must be 1–60 characters' });
  if (!isDate(start) || !isDate(end) || end < start) return res.status(400).json({ error: 'Pick a start date and an end date on or after it' });
  if (!['iligan', 'national'].includes(kind)) return res.status(400).json({ error: 'Choose Iligan or Philippines' });
  const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 140) : null;
  let id = 0;
  const { undo } = undoable(req, `Added event ${name.trim()}`, () => [['events', 'id = ?', id]], () => {
    id = Number(db.prepare('INSERT INTO events (name, start_date, end_date, kind, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name.trim(), start, end, kind, cleanNote, new Date().toISOString()).lastInsertRowid);
    logActivity(req, 'event.added', `Added event ${name.trim()} (${start}${end !== start ? ` to ${end}` : ''})`);
  });
  res.status(201).json({ id, undo });
});

app.delete('/api/admin/events/:id', (req, res) => {
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(Number(req.params.id));
  if (!event) return res.status(404).json({ error: 'Event not found' });
  const { undo } = undoable(req, `Removed event ${event.name}`, () => [['events', 'id = ?', event.id]], () => {
    db.prepare('DELETE FROM events WHERE id = ?').run(event.id);
    logActivity(req, 'event.removed', `Removed event ${event.name}`);
  });
  res.json({ ok: true, undo });
});

app.post('/api/admin/events/visibility', (req, res) => {
  const { key, hidden } = req.body ?? {};
  if (typeof key !== 'string' || key.startsWith('custom:') || typeof hidden !== 'boolean') return res.status(400).json({ error: 'Unknown event' });
  const set = hiddenEvents();
  if (hidden) set.add(key);
  else set.delete(key);
  const { undo } = undoable(req, `${hidden ? 'Hid' : 'Showed'} an event`, () => [['settings', 'key = ?', 'hidden_events']], () => {
    setSetting('hidden_events', JSON.stringify([...set]));
  });
  res.json({ hidden: [...set], undo });
});

// Admin: items waiting for approval.
app.get('/api/admin/menu-requests', (req, res) => {
  res.json(db.prepare("SELECT * FROM menu_items WHERE status = 'pending' ORDER BY id").all());
});

// Admin: approve (optionally fixing name, category or price first) or reject.
app.post('/api/admin/menu-requests/:id', (req, res) => {
  const item = db.prepare("SELECT * FROM menu_items WHERE id = ? AND status = 'pending'").get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'This request was already handled' });

  const { decision } = req.body ?? {};
  const now = new Date().toISOString();
  let apply;
  if (decision === 'reject') {
    apply = () => {
      db.prepare("UPDATE menu_items SET status = 'rejected', active = 0, reviewed_at = ? WHERE id = ?").run(now, item.id);
      logActivity(req, 'menu.rejected', `Rejected menu item ${item.name}`);
    };
  } else if (decision === 'approve') {
    const edited = {
      name: req.body.name ?? item.name,
      category: req.body.category ?? item.category,
      priceCents: req.body.priceCents ?? item.price_cents,
    };
    const problem = menuItemProblem(edited, item.id);
    if (problem) return res.status(400).json({ error: problem });
    apply = () => {
      db.prepare(
        "UPDATE menu_items SET status = 'approved', name = ?, category = ?, price_cents = ?, reviewed_at = ? WHERE id = ?"
      ).run(edited.name.trim(), edited.category.trim(), edited.priceCents, now, item.id);
      logActivity(req, 'menu.approved',
        `Approved menu item ${edited.name.trim()} (${edited.category.trim()}) at ${money(edited.priceCents)}`);
    };
  } else {
    return res.status(400).json({ error: 'decision must be approve or reject' });
  }
  const { undo } = undoable(req, `${decision === 'approve' ? 'Approved' : 'Rejected'} ${item.name}`, () => [['menu_items', 'id = ?', item.id]], apply);

  io.to(['pos', 'barista', 'admin']).emit('menu.updated');
  res.json({ ...db.prepare('SELECT * FROM menu_items WHERE id = ?').get(item.id), undo });
});

// ---------- Admin: floor plan, add-ons and discounts ----------

app.get('/api/admin/setup', (req, res) => {
  res.json({
    ...floorState(),
    addons: activeAddons(),
    discounts: activeDiscounts(),
    categories: db.prepare("SELECT DISTINCT category FROM menu_items WHERE active = 1 AND status = 'approved' ORDER BY category").all().map((r) => r.category),
  });
});

// Size of a table on the floor: 2 seats square, 4 seats long (turned = standing the other way).
const TABLE_SIZE = { 2: [100, 100], 4: [160, 110] };
const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

// Checks a table or landmark from the floor editor and keeps it on the floor.
function readFloorItem(raw, current = null) {
  const kind = current?.kind ?? (raw?.kind === 'landmark' ? 'landmark' : 'table');
  const name = raw?.name === undefined ? current?.name : cleanText(raw.name, 20);
  if (!name) throw httpError(400, 'Give it a name, e.g. T5 or Window 2');
  if (kind === 'table' && db.prepare("SELECT 1 FROM floor_tables WHERE lower(name) = lower(?) AND id != ? AND active = 1 AND kind = 'table'")
    .get(name, current?.id ?? 0)) {
    throw httpError(400, `There is already a table called ${name}`);
  }
  const seats = kind === 'table' ? Number(raw?.seats ?? current?.seats ?? 4) : 0;
  if (kind === 'table' && !TABLE_SIZE[seats]) throw httpError(400, 'Tables have 2 or 4 seats');
  let w = Math.round(Number(raw?.w ?? current?.w ?? 160));
  let h = Math.round(Number(raw?.h ?? current?.h ?? 60));
  if (kind === 'table') {
    const turned = typeof raw?.turned === 'boolean' ? raw.turned : current ? current.h > current.w : false;
    const [long, short] = TABLE_SIZE[seats];
    [w, h] = turned ? [short, long] : [long, short];
  } else if (!(w >= 30 && w <= FLOOR.w && h >= 30 && h <= FLOOR.h)) {
    throw httpError(400, "That size doesn't fit on the floor");
  }
  const x = clamp(Math.round(Number(raw?.x ?? current?.x ?? 20)), 0, FLOOR.w - w);
  const y = clamp(Math.round(Number(raw?.y ?? current?.y ?? 20)), 0, FLOOR.h - h);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw httpError(400, 'Invalid position');
  return { name, kind, seats, x, y, w, h };
}

const findFloorItem = (id) => db.prepare('SELECT * FROM floor_tables WHERE id = ? AND active = 1').get(Number(id));

app.post('/api/admin/floor', (req, res) => {
  const f = readFloorItem(req.body);
  let id = 0;
  const { undo } = undoable(req, `Added ${f.name} to the floor plan`, () => [['floor_tables', 'id = ?', id]], () => {
    id = Number(db.prepare('INSERT INTO floor_tables (name, kind, seats, x, y, w, h) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(f.name, f.kind, f.seats, f.x, f.y, f.w, f.h).lastInsertRowid);
  });
  announceFloor();
  res.status(201).json({ ...f, id, undo });
});

// Move, rename, turn, or change the seats.
app.patch('/api/admin/floor/:id', (req, res) => {
  const current = findFloorItem(req.params.id);
  if (!current) return res.status(404).json({ error: 'Not on the floor plan any more' });
  const f = readFloorItem(req.body, current);
  const text = f.name !== current.name ? `Renamed ${current.name} to ${f.name}`
    : f.seats !== current.seats ? `${f.name}: ${f.seats} seats`
    : f.w !== current.w || f.h !== current.h ? `Turned or resized ${f.name}` : `Moved ${f.name}`;
  const { undo } = undoable(req, text, () => [['floor_tables', 'id = ?', current.id]], () => {
    db.prepare('UPDATE floor_tables SET name = ?, seats = ?, x = ?, y = ?, w = ?, h = ? WHERE id = ?')
      .run(f.name, f.seats, f.x, f.y, f.w, f.h, current.id);
  });
  announceFloor();
  res.json({ ...f, id: current.id, undo });
});

app.delete('/api/admin/floor/:id', (req, res) => {
  const current = findFloorItem(req.params.id);
  if (!current) return res.status(404).json({ error: 'Already removed' });
  if (current.kind === 'table' && openSeating(current.id)) {
    return res.status(409).json({ error: `Guests are still at ${current.name}. Mark them as left first.` });
  }
  const { undo } = undoable(req, `Removed ${current.name} from the floor plan`, () => [['floor_tables', 'id = ?', current.id]], () => {
    db.prepare('UPDATE floor_tables SET active = 0 WHERE id = ?').run(current.id);
  });
  announceFloor();
  res.json({ ok: true, undo });
});

function readAddon(raw, current = null) {
  const name = raw?.name === undefined ? current?.name : cleanText(raw.name, 40);
  if (!name) throw httpError(400, 'Give the add-on a name, e.g. Extra shot or No onions');
  if (db.prepare('SELECT 1 FROM addons WHERE lower(name) = lower(?) AND id != ? AND active = 1').get(name, current?.id ?? 0)) {
    throw httpError(400, `"${name}" is already an add-on`);
  }
  const priceCents = raw?.priceCents === undefined ? current?.price_cents : raw.priceCents;
  if (!Number.isInteger(priceCents) || priceCents < 0 || priceCents > 100_000) {
    throw httpError(400, 'Enter a price, or 0 for a free request such as "No onions"');
  }
  const categories = raw?.categories === undefined ? JSON.parse(current?.categories ?? '[]') : raw.categories;
  if (!Array.isArray(categories) || categories.some((c) => typeof c !== 'string' || !c.trim() || c.length > 30)) {
    throw httpError(400, 'Choose the menu categories it is offered for');
  }
  return { name, priceCents, categories: JSON.stringify([...new Set(categories.map((c) => c.trim()))]) };
}

const announceMenu = () => io.to([...SELLERS, 'admin']).emit('menu.updated');
const findAddonActive = (id) => db.prepare('SELECT * FROM addons WHERE id = ? AND active = 1').get(Number(id));

app.post('/api/admin/addons', (req, res) => {
  const a = readAddon(req.body);
  let id = 0;
  const { undo } = undoable(req, `Added add-on ${a.name}`, () => [['addons', 'id = ?', id]], () => {
    id = Number(db.prepare('INSERT INTO addons (name, price_cents, categories) VALUES (?, ?, ?)').run(a.name, a.priceCents, a.categories).lastInsertRowid);
    logActivity(req, 'addon.added', `Added add-on ${a.name} (${money(a.priceCents)})`);
  });
  announceMenu();
  res.status(201).json({ id, undo });
});

app.patch('/api/admin/addons/:id', (req, res) => {
  const current = findAddonActive(req.params.id);
  if (!current) return res.status(404).json({ error: 'Add-on not found' });
  const a = readAddon(req.body, current);
  const { undo } = undoable(req, `Changed add-on ${a.name}`, () => [['addons', 'id = ?', current.id]], () => {
    db.prepare('UPDATE addons SET name = ?, price_cents = ?, categories = ? WHERE id = ?').run(a.name, a.priceCents, a.categories, current.id);
    if (a.priceCents !== current.price_cents) logActivity(req, 'addon.changed', `Add-on ${a.name}: ${money(current.price_cents)} → ${money(a.priceCents)}`);
  });
  announceMenu();
  res.json({ ok: true, undo });
});

app.delete('/api/admin/addons/:id', (req, res) => {
  const current = findAddonActive(req.params.id);
  if (!current) return res.status(404).json({ error: 'Already removed' });
  const { undo } = undoable(req, `Removed add-on ${current.name}`, () => [['addons', 'id = ?', current.id]], () => {
    db.prepare('UPDATE addons SET active = 0 WHERE id = ?').run(current.id);
    logActivity(req, 'addon.removed', `Removed add-on ${current.name}`);
  });
  announceMenu();
  res.json({ ok: true, undo });
});

function readDiscountSetup(raw, current = null) {
  const name = raw?.name === undefined ? current?.name : cleanText(raw.name, 40);
  if (!name) throw httpError(400, 'Give the discount a name, e.g. Senior Citizen');
  if (db.prepare('SELECT 1 FROM discounts WHERE lower(name) = lower(?) AND id != ? AND active = 1').get(name, current?.id ?? 0)) {
    throw httpError(400, `"${name}" is already a discount`);
  }
  const percent = raw?.percent === undefined ? current?.percent : Number(raw.percent);
  if (!(percent > 0 && percent <= 100)) throw httpError(400, 'Enter a percentage between 1 and 100');
  const needsId = raw?.needsId === undefined ? current?.needs_id : raw.needsId ? 1 : 0;
  return { name, percent: Math.round(percent * 100) / 100, needsId };
}
const findDiscountActive = (id) => db.prepare('SELECT * FROM discounts WHERE id = ? AND active = 1').get(Number(id));

app.post('/api/admin/discounts', (req, res) => {
  const d = readDiscountSetup(req.body);
  let id = 0;
  const { undo } = undoable(req, `Added discount ${d.name}`, () => [['discounts', 'id = ?', id]], () => {
    id = Number(db.prepare('INSERT INTO discounts (name, percent, needs_id) VALUES (?, ?, ?)').run(d.name, d.percent, d.needsId).lastInsertRowid);
    logActivity(req, 'discount.added', `Added discount ${d.name} (${d.percent}%)`);
  });
  announceMenu();
  res.status(201).json({ id, undo });
});

app.patch('/api/admin/discounts/:id', (req, res) => {
  const current = findDiscountActive(req.params.id);
  if (!current) return res.status(404).json({ error: 'Discount not found' });
  const d = readDiscountSetup(req.body, current);
  const { undo } = undoable(req, `Changed discount ${d.name}`, () => [['discounts', 'id = ?', current.id]], () => {
    db.prepare('UPDATE discounts SET name = ?, percent = ?, needs_id = ? WHERE id = ?').run(d.name, d.percent, d.needsId, current.id);
    logActivity(req, 'discount.changed', `Discount ${d.name}: ${d.percent}%${d.needsId ? ', needs an ID' : ''}`);
  });
  announceMenu();
  res.json({ ok: true, undo });
});

app.delete('/api/admin/discounts/:id', (req, res) => {
  const current = findDiscountActive(req.params.id);
  if (!current) return res.status(404).json({ error: 'Already removed' });
  const { undo } = undoable(req, `Removed discount ${current.name}`, () => [['discounts', 'id = ?', current.id]], () => {
    db.prepare('UPDATE discounts SET active = 0 WHERE id = ?').run(current.id);
    logActivity(req, 'discount.removed', `Removed discount ${current.name}`);
  });
  announceMenu();
  res.json({ ok: true, undo });
});

// ---------- Undo ----------

app.use('/api/undo', requireRole('pos', 'barista', 'kitchen', 'inventory'));

// Today's changes made on this screen by this person, newest first.
app.get('/api/undo', (req, res) => {
  res.json(db.prepare(
    `SELECT id, at, label FROM undo_log
      WHERE role = ? AND staff_id = ? AND business_date = ? AND undone_at IS NULL ORDER BY id DESC LIMIT 20`
  ).all(req.role, req.staff?.id ?? 0, localDate()));
});

app.post('/api/undo/:id', (req, res) => {
  const entry = db.prepare('SELECT * FROM undo_log WHERE id = ? AND role = ? AND staff_id = ?')
    .get(Number(req.params.id), req.role, req.staff?.id ?? 0);
  if (!entry) return res.status(404).json({ error: 'Nothing to undo' });
  if (entry.undone_at) return res.status(409).json({ error: 'Already undone' });
  if (entry.business_date !== localDate()) return res.status(403).json({ error: "Only today's changes can be undone" });
  const changes = JSON.parse(entry.changes);
  const orderId = changes.find((c) => c.table === 'orders')?.key ?? null;

  transaction(() => {
    if (entry.kind === 'sale') {
      // Undoing a sale voids it, so the receipt number and the record stay. The table it seated is cleared.
      const order = loadOrder(orderId);
      const problem = changeProblem(order, req);
      if (problem) throw httpError(...problem);
      voidOrder(req, order, 'Undone at the till');
      db.prepare('UPDATE orders SET seating_id = NULL WHERE id = ?').run(order.id);
      db.exec('SAVEPOINT seat');
      try {
        restore(changes.filter((c) => c.table === 'seatings'));
        db.exec('RELEASE seat');
      } catch (err) {
        db.exec('ROLLBACK TO seat');
        db.exec('RELEASE seat');
        if (err.status !== 409) throw err;
      }
    } else {
      restore(changes);
    }
    db.prepare('UPDATE undo_log SET undone_at = ? WHERE id = ?').run(new Date().toISOString(), entry.id);
    logActivity(req, 'undo', `Undid: ${entry.label}`, orderId);
  });
  announceUndo(req, changes);
  res.json({ ok: true, label: entry.label });
});

// Tells every screen what an undo changed.
function announceUndo(req, changes) {
  const tables = new Set(changes.map((c) => c.table));
  const orderIds = new Set(changes.filter((c) => c.table === 'orders').map((c) => c.key));
  for (const c of changes) if (c.table === 'order_items') orderIds.add((c.after ?? c.before).order_id);
  for (const id of orderIds) {
    const order = loadOrder(id);
    if (order) io.to(SELLER_ROOMS).emit('order.updated', order);
  }
  if (orderIds.size || tables.has('seatings') || tables.has('floor_tables')) announceFloor();
  if (['menu_items', 'addons', 'discounts'].some((t) => tables.has(t))) announceMenu();
  if (tables.has('feedback')) io.to('admin').emit('feedback.updated');
  for (const c of changes.filter((c) => c.table === 'inventory_items')) {
    const item = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(c.key);
    if (c.after && item.quantity !== c.after.quantity) logStock(req, item, 'undone', item.quantity - c.after.quantity, 'Undo');
    if (item.active) announceStock(req, c.after, item);
    else io.to([...STOCK_KEEPERS, 'admin']).emit('inventory.updated', item);
  }
  io.to('admin').emit('undo.done');
}

app.use((err, req, res, next) => {
  if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: err.message, ...(err.pin ? { code: 'pin' } : {}) });
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

// Live updates need a login too. Each screen joins a room named after its role,
// and each broadcast above names the rooms that need it.
io.use((socket, next) => {
  const session = readSession(socket.handshake.headers.cookie);
  if (!session) return next(new Error('unauthorized'));
  socket.data.role = session.role;
  socket.data.staffId = session.staff?.id ?? 0;
  next();
});
io.on('connection', (socket) => socket.join(socket.data.role));

// Close the database cleanly when stopped or restarted (npm run dev restarts on every edit),
// so the next start never finds it locked.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    io.close();
    httpServer.close();
    db.close();
    process.exit(0);
  });
}

httpServer.listen(PORT, () => {
  // Addresses the iPad and kitchen screen can use on the same Wi-Fi.
  const lanHosts = Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a?.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
  console.log(`5 Way System running on port ${PORT}`);
  for (const host of ['localhost', ...lanHosts]) {
    console.log(`  http://${host}:${PORT}   (POS: /pos  Barista: /barista  Kitchen: /kitchen  Inventory: /inventory  Admin: /admin)`);
  }
});
