import { db } from '../core/db.js';

// The remits table and the staff columns for shifts and Remit Verifiers (routes in ./routes.js).
export function initRemitSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remits (
      id               INTEGER PRIMARY KEY,
      station          TEXT    NOT NULL,
      staff_id         INTEGER,
      staff_name       TEXT,
      shift_name       TEXT,
      shift_end        TEXT,             -- when their shift was meant to end (ISO), if known
      period_from      TEXT    NOT NULL, -- the cash in this remit was taken after this…
      period_to        TEXT    NOT NULL, -- …and up to this (when they counted)
      expected_cents   INTEGER NOT NULL, -- cash sales in the period: what should be in the drawer
      counted_cents    INTEGER NOT NULL,
      difference_cents INTEGER NOT NULL, -- counted − expected: + over, − short
      denominations    TEXT    NOT NULL, -- {"100000": 3, "50000": 1, …} (centavos: count)
      card_cents       INTEGER NOT NULL DEFAULT 0,
      qr_cents         INTEGER NOT NULL DEFAULT 0,
      sale_count       INTEGER NOT NULL DEFAULT 0,
      checklist        TEXT    NOT NULL DEFAULT '{}',
      note             TEXT,             -- the cashier's explanation of a difference
      flags            TEXT    NOT NULL DEFAULT '[]', -- what slowed the remit down (weekly feedback)
      flag_note        TEXT,
      overtime_minutes INTEGER NOT NULL DEFAULT 0,
      status           TEXT    NOT NULL, -- verified | pending (waiting for the owner)
      verified_by      TEXT,
      verified_at      TEXT,
      verify_note      TEXT,
      created_at       TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_remits_station ON remits(station, period_to);
  `);
  const cols = db.prepare('PRAGMA table_info(staff)').all().map((c) => c.name);
  if (!cols.includes('remit_verifier')) db.exec('ALTER TABLE staff ADD COLUMN remit_verifier INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('shifts')) db.exec("ALTER TABLE staff ADD COLUMN shifts TEXT NOT NULL DEFAULT '[]'");
}
