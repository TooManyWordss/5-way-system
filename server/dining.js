import { floorMetricsVisits } from './tables/metrics.js';
import { registerDining } from '../dining-server.js';
import { app, storeBroadcast } from './core/http.js';
import { db } from './core/db.js';
import { currentStore, TAX_RATE, receiptForStore } from './core/config.js';
import { requireRole } from './auth/sessions.js';
import { loadOrder, logActivity } from './sales/orders.js';
import { announceStock, applyRecipes } from './inventory/stock.js';
import { dishDetails } from './menu/details.js';
import { codeRequired, staffByCode, ALL_ROLES } from './staff/codes.js';
import { logPin } from './staff/pins.js';
import { money } from './core/dates.js';

// Settling a table's bill on the cashier's login: the PIN history records who settled it (or the wrong code).
function codeUsed(req, staff, code, result) {
  const receipt = result?.result?.receipt;
  if (staff) return logPin(req.role, staff, 'bill out', 'ok', receipt?.id ?? null, receipt ? `Order #${receipt.receipt_no} · ${money(receipt.total_cents)}` : null);
  if (code) { const other = staffByCode(code, ALL_ROLES); logPin(req.role, other, 'bill out', other ? 'denied' : 'wrong'); }
}
registerDining({ app, db, requireRole, currentStore, broadcast: storeBroadcast, taxRate: TAX_RATE, loadOrder, logActivity, announceStock, applyRecipes, extraMetricsVisits: floorMetricsVisits, receiptConfig: () => receiptForStore('cashier'), dishDetails, staffCode: { required: codeRequired, find: staffByCode, used: codeUsed } });
