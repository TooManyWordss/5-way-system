import { db } from '../core/db.js';

// A waiter's request to move a party to another table, waiting for the cashier (see requests.js).
export function initRequestSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS table_moves (
      id            INTEGER PRIMARY KEY,
      from_table_id INTEGER NOT NULL,
      to_table_id   INTEGER NOT NULL,
      requested_at  TEXT    NOT NULL,
      requested_by  TEXT,
      status        TEXT    NOT NULL DEFAULT 'waiting', -- waiting | approved | rejected
      closed_at     TEXT,
      closed_by     TEXT
    );
  `);
}
