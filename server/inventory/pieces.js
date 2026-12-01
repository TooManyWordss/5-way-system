import { db } from '../core/db.js';
import { app } from '../core/http.js';
import { requireRole, SELLERS } from '../auth/sessions.js';
import { qtyText } from './stock.js';
import { MAX_GRAMS } from '../../weighed.js';
import { pieceStockFor, piecesOf, syncCount } from './piece-store.js';

// Routes for steaks stocked piece by piece (see piece-store.js). Loaded after the inventory login checks.

// ----- Routes -----

// The pieces in stock: for the inventory screen (by stock item) and for the till (by menu item).
app.get('/api/inventory/:id/pieces', (req, res) => {
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ? AND active = 1 AND weighed = 1').get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'That item isn’t stocked by the piece' });
  res.json({ item, pieces: piecesOf(item.id) });
});
app.get('/api/menu-pieces/:menuItemId', requireRole(...SELLERS), (req, res) => {
  const stock = pieceStockFor(Number(req.params.menuItemId));
  res.json({ stock: stock ? { id: stock.id, name: stock.name } : null, pieces: stock ? piecesOf(stock.id) : [] });
});

// Pieces came in: one weight per piece, in grams.
app.post('/api/inventory/:id/pieces', (req, res) => {
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ? AND active = 1 AND weighed = 1').get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'That item isn’t stocked by the piece' });
  const weights = req.body?.weights;
  if (!Array.isArray(weights) || !weights.length || weights.length > 100) return res.status(400).json({ error: 'Enter how many pieces came in and weigh each one' });
  const bad = weights.findIndex((g) => !Number.isInteger(g) || g < 1 || g > MAX_GRAMS);
  if (bad >= 0) return res.status(400).json({ error: `Piece ${bad + 1}: enter its weight in whole grams (1–${MAX_GRAMS})` });
  const now = new Date().toISOString(), by = req.staff?.name ?? null;
  let tell;
  db.exec('SAVEPOINT pieces_write');
  try {
    const add = db.prepare('INSERT INTO steak_pieces (inventory_item_id, grams, added_at, added_by) VALUES (?, ?, ?, ?)');
    for (const g of weights) add.run(item.id, g, now, by);
    tell = syncCount(req, item.id, `${weights.length} piece${weights.length === 1 ? '' : 's'} in: ${weights.map((g) => `${g} g`).join(', ')}`);
    db.exec('RELEASE pieces_write');
  } catch (err) {
    db.exec('ROLLBACK TO pieces_write; RELEASE pieces_write');
    throw err;
  }
  tell();
  res.status(201).json({ item: db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(item.id), pieces: piecesOf(item.id) });
});

// A piece that won't be sold (spoiled, used for staff, counted wrong) leaves the stock with a reason.
app.post('/api/inventory/pieces/:pieceId/remove', (req, res) => {
  const piece = db.prepare("SELECT * FROM steak_pieces WHERE id = ? AND status = 'in_stock'").get(Number(req.params.pieceId));
  if (!piece) return res.status(404).json({ error: 'That piece is no longer in stock' });
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim().slice(0, 120) : null;
  if (!reason) return res.status(400).json({ error: 'Say why the piece is taken out' });
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(piece.inventory_item_id);
  let tell;
  db.exec('SAVEPOINT pieces_write');
  try {
    db.prepare("UPDATE steak_pieces SET status = 'removed', closed_at = ?, closed_by = ?, note = ? WHERE id = ?").run(new Date().toISOString(), req.staff?.name ?? null, reason, piece.id);
    tell = syncCount(req, item.id, `Took out a ${piece.grams} g piece: ${reason}`);
    db.exec('RELEASE pieces_write');
  } catch (err) {
    db.exec('ROLLBACK TO pieces_write; RELEASE pieces_write');
    throw err;
  }
  tell();
  res.json({ item: db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(item.id), pieces: piecesOf(item.id), left: qtyText(db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(item.id)) });
});
