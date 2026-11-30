import { currentStore } from '../core/config.js';
import { db } from '../core/db.js';
import { getSetting, setSetting } from '../core/settings.js';
import { announceStock, logStock } from './stock.js';
import { MAX_GRAMS } from '../../weighed.js';

// ---------- Steaks weighed piece by piece ----------
// The USDA Prime and the A5 Wagyu are stocked piece by piece: staff say how many pieces came in and type each
// piece's weight, and every piece is kept on its own (steak_pieces). The till sells a steak by picking one of those
// pieces, so the weight and price come from the piece and that piece leaves the stock; voiding the order puts it
// back. For these items the stock count is always the number of pieces in stock.

const WEIGHED_STOCK = ['USDA Prime', 'Japanese Wagyu']; // inventory items stocked by the piece
const WAGYU_STEAK = ['Japanese Kobe A5 Wagyu Steak', 'Japanese Wagyu']; // menu item → its stock, if not linked yet

export function initPieceSchema() {
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  if (!cols('inventory_items').has('weighed')) db.exec('ALTER TABLE inventory_items ADD COLUMN weighed INTEGER NOT NULL DEFAULT 0');
  if (!cols('order_items').has('piece_id')) db.exec('ALTER TABLE order_items ADD COLUMN piece_id INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS steak_pieces (
      id                INTEGER PRIMARY KEY,
      inventory_item_id INTEGER NOT NULL REFERENCES inventory_items(id),
      grams             INTEGER NOT NULL,
      status            TEXT    NOT NULL DEFAULT 'in_stock', -- in_stock | sold | removed
      added_at          TEXT    NOT NULL,
      added_by          TEXT,
      order_id          INTEGER,                             -- the order it was sold on
      closed_at         TEXT,
      closed_by         TEXT,
      note              TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_steak_pieces_item ON steak_pieces(inventory_item_id, status);
  `);
  if (currentStore() !== 'ambiente' || getSetting('steaks_by_piece', '') === 'done') return;
  for (const name of WEIGHED_STOCK) {
    const item = db.prepare('SELECT * FROM inventory_items WHERE lower(name) = lower(?) AND active = 1').get(name);
    if (!item) continue;
    db.prepare('UPDATE inventory_items SET weighed = 1, unit = ? WHERE id = ?').run('pcs', item.id);
    syncCount({ role: 'admin' }, item.id, 'Now stocked piece by piece: count the pieces and weigh each one');
  }
  // The Wagyu steak takes its pieces from the Japanese Wagyu stock, unless the owner already linked it to something.
  const [dish, stock] = WAGYU_STEAK;
  const menuItem = db.prepare("SELECT id FROM menu_items WHERE name = ? AND active = 1 AND status = 'approved'").get(dish);
  const item = db.prepare('SELECT id FROM inventory_items WHERE name = ? AND active = 1').get(stock);
  if (menuItem && item && !db.prepare('SELECT 1 FROM menu_recipes WHERE menu_item_id = ?').get(menuItem.id)) {
    db.prepare('INSERT INTO menu_recipes (menu_item_id, inventory_item_id, qty) VALUES (?, ?, 1)').run(menuItem.id, item.id);
  }
  setSetting('steaks_by_piece', 'done');
}

export const piecesOf = (itemId) => db.prepare("SELECT id, grams, added_at, added_by FROM steak_pieces WHERE inventory_item_id = ? AND status = 'in_stock' ORDER BY grams, id").all(itemId);
// The weighed stock a menu item sells from (through its recipe), or null when it isn't sold by the piece.
export const pieceStockFor = (menuItemId) => db.prepare(
  `SELECT i.* FROM menu_recipes r JOIN inventory_items i ON i.id = r.inventory_item_id
    WHERE r.menu_item_id = ? AND i.active = 1 AND i.weighed = 1 LIMIT 1`
).get(menuItemId) ?? null;

// Sets a weighed item's count to the pieces in stock, with a line in the stock history.
// Returns a function that tells the screens (call it after the transaction).
export function syncCount(req, itemId, note) {
  const before = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(itemId);
  const quantity = db.prepare("SELECT COUNT(*) AS n FROM steak_pieces WHERE inventory_item_id = ? AND status = 'in_stock'").get(itemId).n;
  if (before.quantity === quantity) return () => {};
  db.prepare('UPDATE inventory_items SET quantity = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(quantity, new Date().toISOString(), req.staff?.name ?? null, itemId);
  logStock(req, { ...before, quantity }, 'count', quantity - before.quantity, note);
  return () => announceStock(req, before, db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(itemId));
}

// For a sale: the piece the till picked for this menu item, if it's still in stock. Throws a message otherwise.
// A weighed steak with pieces in stock must name one; with none recorded, the typed weight is accepted.
export function pieceForSale(menuItem, pieceId) {
  const stock = pieceStockFor(menuItem.id);
  if (!stock) return null;
  if (pieceId == null) {
    if (piecesOf(stock.id).length) throw new Error(`Pick which ${menuItem.name} piece from stock (each piece is weighed)`);
    return null;
  }
  const piece = db.prepare("SELECT * FROM steak_pieces WHERE id = ? AND inventory_item_id = ? AND status = 'in_stock'").get(Number(pieceId), stock.id);
  if (!piece) throw new Error(`That ${menuItem.name} piece was already sold or removed. Pick another.`);
  return piece;
}

// Inside a sale's transaction: the pieces on these order lines leave the stock. Returns the screens' update.
export function sellPieces(req, orderId) {
  const rows = db.prepare('SELECT DISTINCT p.inventory_item_id AS item, oi.piece_id AS piece FROM order_items oi JOIN steak_pieces p ON p.id = oi.piece_id WHERE oi.order_id = ?').all(orderId);
  const now = new Date().toISOString();
  for (const r of rows) {
    db.prepare("UPDATE steak_pieces SET status = 'sold', order_id = ?, closed_at = ?, closed_by = ? WHERE id = ? AND status = 'in_stock'")
      .run(orderId, now, req.staff?.name ?? null, r.piece);
  }
  const done = [...new Set(rows.map((r) => r.item))].map((item) => syncCount(req, item, `Sold on order ${orderId}`));
  return () => done.forEach((f) => f());
}

// Inside an edit's or void's transaction: pieces whose line is no longer on the order go back in stock.
export function returnPieces(req, orderId, voided = false) {
  const stillOn = new Set(voided ? [] : db.prepare('SELECT piece_id FROM order_items WHERE order_id = ? AND piece_id IS NOT NULL').all(orderId).map((r) => r.piece_id));
  const back = db.prepare("SELECT * FROM steak_pieces WHERE order_id = ? AND status = 'sold'").all(orderId).filter((p) => !stillOn.has(p.id));
  for (const p of back) db.prepare("UPDATE steak_pieces SET status = 'in_stock', order_id = NULL, closed_at = NULL, closed_by = NULL WHERE id = ?").run(p.id);
  const done = [...new Set(back.map((p) => p.inventory_item_id))].map((item) => syncCount(req, item, `Back from order ${orderId}`));
  return () => done.forEach((f) => f());
}

