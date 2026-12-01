import { currentStore } from '../core/config.js';
import { db } from '../core/db.js';
import { getSetting, setSetting } from '../core/settings.js';

// Every table of a kind is drawn the same size: a 2-seater is a small square with the two chairs
// facing each other; anything bigger is a long table, lying the way it was drawn.
export const TWO_SEATER = 44, LONG_SIDE = 90, SHORT_SIDE = 50;
export function tableSize(seats, upright = false) {
  if (seats <= 2) return { w: TWO_SEATER, h: TWO_SEATER };
  return upright ? { w: SHORT_SIDE, h: LONG_SIDE } : { w: LONG_SIDE, h: SHORT_SIDE };
}
// Resizes a table about its centre, so it stays where it was on the map.
export function resized(t, seats = t.seats) {
  const { w, h } = tableSize(seats, t.h > t.w);
  return { w, h, x: Math.max(0, Math.round(t.x + (t.w - w) / 2)), y: Math.max(70, Math.round(t.y + (t.h - h) / 2)) };
}
// Café Ambiente's floor, from the owner's sketch (Nov 2026): [name, seats, x, y, w, h] on the 1280 × 720 map.
// Left of the wall: O-1…O-5. Inside: L-1…L-3 by the wall, S-1/S-2 along the top, S-3…S-5 down the right,
// W-1…W-3 in the middle, C-1…C-4 beside the counter, F-1…F-4 at the far right (F-3 and F-4 are round).
// Small tables seat 2, long ones 4. The owner can rename, add, remove, move and re-seat them in Admin.
const T = (name, seats, x, y, upright = false) => [name, seats, x, y, ...Object.values(tableSize(seats, upright))];
export const AMBIENTE_TABLES = () => [
  T('O-5', 2, 110, 235), T('O-4', 2, 205, 295), T('O-3', 2, 205, 398), T('O-2', 2, 134, 476), T('O-1', 4, 200, 600, true),
  T('L-3', 4, 381, 140), T('L-1', 4, 320, 296, true), T('L-2', 2, 464, 263),
  T('S-1', 4, 655, 120), T('S-2', 2, 836, 84),
  T('W-1', 2, 890, 168), T('W-2', 2, 902, 248), T('W-3', 2, 908, 328),
  T('S-3', 4, 1030, 104), T('S-4', 4, 1030, 216), T('S-5', 4, 1040, 326),
  T('C-1', 2, 750, 420), T('C-3', 2, 845, 420), T('C-2', 2, 750, 535), T('C-4', 2, 845, 535),
  T('F-3', 2, 945, 420), T('F-4', 2, 945, 560), T('F-1', 4, 1060, 436), T('F-2', 4, 1085, 560),
];
// Bump when the layout above changes: the tables of the previous built-in layout are replaced once by the new
// drawing. They're switched off, not deleted, so past receipts keep their table; tables the owner added stay.
const LAYOUT_VERSION = 'ambiente-2026-11-sketch';
const PREVIOUS_LAYOUT = ['Balcony 1', 'Balcony 2', 'Balcony 3', 'Balcony 4', 'Couch', ...Array.from({ length: 16 }, (_, i) => `Table ${i + 1}`)];
export function seedTables() {
  if (currentStore() === 'ambiente' && getSetting('tables_layout', '') !== LAYOUT_VERSION) {
    const insert = db.prepare('INSERT INTO floor_tables (name, seats, x, y, w, h, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE floor_tables SET active = 0 WHERE active = 1 AND name IN (${PREVIOUS_LAYOUT.map(() => '?').join(', ')})`).run(...PREVIOUS_LAYOUT);
      const taken = new Set(db.prepare('SELECT lower(name) AS n FROM floor_tables WHERE active = 1').all().map((r) => r.n));
      for (const t of AMBIENTE_TABLES()) if (!taken.has(t[0].toLowerCase())) insert.run(...t, now);
      setSetting('tables_layout', LAYOUT_VERSION);
      setSetting('tables_seeded', '1');
      setSetting('tables_uniform', '1'); // drawn at the standard sizes already
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  if (getSetting('tables_uniform', '') !== '1') {
    const update = db.prepare('UPDATE floor_tables SET x = ?, y = ?, w = ?, h = ? WHERE id = ?');
    for (const t of db.prepare('SELECT * FROM floor_tables').all()) {
      const { x, y, w, h } = resized(t);
      update.run(x, y, w, h, t.id);
    }
    setSetting('tables_uniform', '1');
  }
}
