import { db } from '../core/db.js';

// When each cashier shift ended (routes in ./routes.js). A shift runs from the previous end (or the start of the day)
// to its end; the one still running has no row yet.
export function initShiftSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shift_ends (
      id         INTEGER PRIMARY KEY,
      station    TEXT    NOT NULL,
      ended_at   TEXT    NOT NULL,
      staff_id   INTEGER,
      staff_name TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_shift_ends ON shift_ends(station, ended_at);
  `);
}
