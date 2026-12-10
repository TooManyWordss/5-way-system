import { db } from '../core/db.js';

// The automatic menu price rises (routes and schedule in ./price-rise.js): each rise, and every item's old and new
// price so an owner can put them back.
export function initPriceRiseSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS price_rises (
      id          INTEGER PRIMARY KEY,
      at          TEXT    NOT NULL,
      percent     REAL    NOT NULL,
      due_date    TEXT    NOT NULL,     -- the scheduled date it ran for (YYYY-MM-DD, Manila)
      reverted_at TEXT,
      reverted_by TEXT,
      kept_count  INTEGER               -- items left alone on revert because their price had changed since
    );
    CREATE TABLE IF NOT EXISTS price_rise_items (
      rise_id      INTEGER NOT NULL,
      menu_item_id INTEGER NOT NULL,
      name         TEXT    NOT NULL,
      category     TEXT    NOT NULL,
      old_cents    INTEGER NOT NULL,
      new_cents    INTEGER NOT NULL,
      PRIMARY KEY (rise_id, menu_item_id)
    );
    CREATE TABLE IF NOT EXISTS price_rise_seen (
      rise_id INTEGER NOT NULL,
      reader  TEXT    NOT NULL,
      PRIMARY KEY (rise_id, reader)
    );
  `);
}
