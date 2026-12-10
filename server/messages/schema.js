import { db } from '../core/db.js';

// Owner messages to the screens, and the screens' replies (routes in ./routes.js).
export function initMessageSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id            INTEGER PRIMARY KEY,
      thread_id     INTEGER,          -- null for the owner's message; its id for every reply
      from_owner    INTEGER NOT NULL, -- 1: from an owner, 0: a reply from a screen
      from_role     TEXT    NOT NULL, -- admin | pos | barista | kitchen | inventory
      from_staff_id INTEGER,
      from_name     TEXT    NOT NULL,
      to_kind       TEXT,             -- all | screen | person (the owner's message only)
      to_screen     TEXT,
      to_staff_id   INTEGER,
      to_name       TEXT,
      body          TEXT    NOT NULL,
      created_at    TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);
    -- Who has seen each owner message: a person ("s:12") or a screen signed in with its shared PIN ("screen:pos").
    CREATE TABLE IF NOT EXISTS message_seen (
      message_id  INTEGER NOT NULL,
      reader      TEXT    NOT NULL,
      reader_name TEXT    NOT NULL,
      seen_at     TEXT    NOT NULL,
      PRIMARY KEY (message_id, reader)
    );
  `);
}
