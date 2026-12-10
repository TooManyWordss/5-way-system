import { db } from '../core/db.js';

// Menu changes made from the cashier's till (routes in ./till.js): each new item and each price change, who made
// it, and which admin logins have seen the alert.
export function initTillMenuSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS till_menu_changes (
      id           INTEGER PRIMARY KEY,
      menu_item_id INTEGER NOT NULL,
      kind         TEXT    NOT NULL,           -- added | price
      item_name    TEXT    NOT NULL,
      category     TEXT    NOT NULL,
      old_cents    INTEGER,                    -- NULL for a new item
      new_cents    INTEGER NOT NULL,
      at           TEXT    NOT NULL,
      staff_id     INTEGER,
      staff_name   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_till_menu_item ON till_menu_changes(menu_item_id, at);
    CREATE TABLE IF NOT EXISTS till_menu_seen (
      change_id INTEGER NOT NULL,
      reader    TEXT    NOT NULL,              -- 'dev' or 's:<staff id>'
      PRIMARY KEY (change_id, reader)
    );
  `);
}
