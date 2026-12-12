import { db } from '../core/db.js';

// On the house orders (routes in ./house.js). They live here and never in `orders`, so no sales figure, order
// list, table bill or history can count them.
export function initHouseSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS house_orders (
      id           INTEGER PRIMARY KEY,
      client_id    TEXT    NOT NULL UNIQUE,
      status       TEXT    NOT NULL DEFAULT 'pending', -- pending | approved | declined | cancelled
      requested_at TEXT    NOT NULL,
      requested_by TEXT,
      table_name   TEXT    NOT NULL,
      guests       INTEGER,
      items        TEXT    NOT NULL,                   -- JSON: what to make and what to take out of stock
      closed_at    TEXT,
      printed_at   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_house_orders_status ON house_orders(status, requested_at);
    CREATE TABLE IF NOT EXISTS house_answers (
      house_id INTEGER NOT NULL,
      staff_id INTEGER NOT NULL,
      name     TEXT    NOT NULL,
      decision TEXT    NOT NULL,                       -- approve | decline
      at       TEXT    NOT NULL,
      PRIMARY KEY (house_id, staff_id)
    );
  `);
}
